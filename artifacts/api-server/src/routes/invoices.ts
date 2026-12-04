import { Router } from "express";
import { db, invoicesTable, businessesTable, customersTable, productsTable, invoiceCountersTable, auditLogTable } from "@workspace/db";
import { eq, ilike, and, count, gte, lte, desc, sql } from "drizzle-orm";
import { requireAuth, requireBusiness } from "./auth";
import { validateBody, validateQuery, validateParams } from "../middleware/validate";
import { Decimal, dec, paise, rupees, sum, sumBy, splitGst, toColumn, toJson } from "../lib/money";
import { resolveSupplyType } from "../lib/gst";
import { applyStockChanges, applyStockMovement, resolveLineProducts, stockDirectionFor } from "../lib/stock";
import { settleInvoice, deriveStatus } from "../lib/invoice-payments";
import { ListInvoicesQuery, CreateInvoiceBody, UpdateInvoiceBody, UpdateInvoiceStatusBody, EmailInvoiceBody, RepeatInvoiceBody, SaveIrnBody, CancelIrnBody, IdParam } from "../schemas";
import type { TenantRequest, IdParams } from "../lib/http";
import { mapInvoice } from "../lib/serialise";
import QRCode from "qrcode";
import { mailer, invoiceMessage, describeMailError } from "../lib/mailer";
import { recordAudit, actorFrom } from "../lib/audit";
import { logger } from "../lib/logger";
import { buildEinvoiceJson } from "../lib/einvoice";
import { IRP_PATHS, IrpError, duplicateIrn } from "../lib/irp";
import { callIrp } from "../lib/irp-store";

import { books } from "../middleware/books";

const router = Router();

/**
 * Handlers in this router run after `requireAuth` and `requireBusiness`, so
 * the caller's tenant is resolved and the user row is loaded. Typing them this way is what
 * makes a missing or misspelled `businessId` a compile error rather than
 * `undefined` reaching a query.
 */
type Req = TenantRequest<any, any, IdParams>;


/**
 * Why an invoice may not be edited as asked, or `null` if it may.
 * See the PATCH handler for the reasoning; kept here so the check made before
 * the write and the one made under the row lock are the same rule.
 */
function invoiceEditBlock(inv: { status: string; paidAmount: unknown; irn?: string | null }, editsFigures: boolean): string | null {
  if (inv.status === "cancelled") return "A cancelled invoice cannot be changed.";
  // The IRP holds a signed copy of these figures. Changing ours would leave the
  // customer's copy and the government's disagreeing.
  if (editsFigures && inv.irn) {
    return "This invoice has an IRN, so its figures are fixed. Cancel the e-invoice on the IRP, clear the IRN here, then edit.";
  }
  if (editsFigures && dec(inv.paidAmount).greaterThan(0)) {
    return "This invoice has payments recorded against it, so its figures can no longer be edited. Cancel it or issue a credit note instead.";
  }
  // A zero-value invoice can be "paid" with nothing recorded against it. Editing
  // its lines to a real amount would leave it settled with no payment — so only
  // an unpaid invoice has figures that can move, whatever has been paid.
  if (editsFigures && inv.status !== "unpaid") {
    return "Only an unpaid invoice's figures can be edited. Cancel it or issue a credit note instead.";
  }
  return null;
}

function calcGst(items: any[], isInterstate: boolean, tcsRate: unknown = 0) {
  // Each line is rounded to paise here, and the invoice totals are the sum of
  // those rounded values. The previous version accumulated the unrounded
  // amounts, so the stored lines did not add up to the stored total.
  const processed = items.map((item) => {
    const qty = dec(item.quantity ?? 1);
    // Accept both `unitPrice` (frontend) and `rate` (legacy)
    const rate = dec(item.unitPrice ?? item.rate ?? 0);
    const discount = dec(item.discount ?? 0);
    const gstRate = dec(item.gstRate ?? 0);

    const taxableAmount = paise(
      qty.times(rate).times(new Decimal(100).minus(discount)).dividedBy(100),
    );
    const lineGst = paise(taxableAmount.times(gstRate).dividedBy(100));

    const igst = isInterstate ? lineGst : new Decimal(0);
    const { cgst, sgst } = isInterstate
      ? { cgst: new Decimal(0), sgst: new Decimal(0) }
      : splitGst(lineGst);

    return {
      ...item,
      unitPrice: rate.toNumber(),
      taxableAmount: toJson(taxableAmount),
      cgst: toJson(cgst),
      sgst: toJson(sgst),
      igst: toJson(igst),
      // Exactly the sum of this line's own parts.
      totalAmount: toJson(sum([taxableAmount, cgst, sgst, igst])),
    };
  });

  const subtotal = sumBy(processed, (i) => i.taxableAmount);
  const cgst = sumBy(processed, (i) => i.cgst);
  const sgst = sumBy(processed, (i) => i.sgst);
  const igst = sumBy(processed, (i) => i.igst);
  const totalGst = sum([cgst, sgst, igst]);

  // TCS is collected on the whole consideration, GST included, and is part of what the customer pays.
  const tcsAmount = paise(subtotal.plus(totalGst).times(dec(tcsRate ?? 0)).dividedBy(100));
  const payable = subtotal.plus(totalGst).plus(tcsAmount);
  const grandTotal = rupees(payable);
  const roundOff = paise(grandTotal.minus(payable));

  return {
    subtotal: toJson(subtotal),
    cgst: toJson(cgst),
    sgst: toJson(sgst),
    igst: toJson(igst),
    totalGst: toJson(totalGst),
    grandTotal: grandTotal.toNumber(),
    roundOff: toJson(roundOff),
    tcsRate: dec(tcsRate ?? 0).toNumber(),
    tcsAmount: toJson(tcsAmount),
    items: processed,
  };
}

/**
 * The Indian financial year containing a date, as "2025-26". It runs from
 * 1 April to 31 March, so January to March belong to the year before.
 */
export function financialYear(isoDate: string): string {
  const [y, m] = isoDate.split("-").map(Number);
  const startYear = (m ?? 1) >= 4 ? y : y - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

/**
 * Allocate the next invoice number for a business in a given financial year.
 *
 * The counter is incremented and read in one statement, so two concurrent
 * callers serialise on the row and cannot be handed the same number — the old
 * `COUNT(*) + 1` gave both the same answer. Because the counter only ever goes
 * up, deleting an invoice no longer frees its number for reuse either.
 *
 * Runs inside the caller's transaction so a failed insert rolls the allocation
 * back; a gap in the series is a compliance problem of its own.
 */
async function nextInvoiceNumber(
  tx: any,
  businessId: number,
  invoiceDate: string,
): Promise<string> {
  const [business] = await tx.select().from(businessesTable).where(eq(businessesTable.id, businessId)).limit(1);
  const prefix = business?.invoicePrefix ?? "INV";
  const fy = financialYear(invoiceDate);

  const [counter] = await tx
    .insert(invoiceCountersTable)
    .values({ businessId, financialYear: fy, lastNumber: 1 })
    .onConflictDoUpdate({
      target: [invoiceCountersTable.businessId, invoiceCountersTable.financialYear],
      set: { lastNumber: sql`${invoiceCountersTable.lastNumber} + 1` },
    })
    .returning();

  return `${prefix}-${fy}-${String(counter.lastNumber).padStart(4, "0")}`;
}

router.get("/", requireAuth, requireBusiness, validateQuery(ListInvoicesQuery), async (req: Req, res) => {
  const businessId = req.businessId;
  const { search, type, status, customerId, fromDate, toDate, page, limit } = req.validatedQuery;
  const conditions: any[] = [eq(invoicesTable.businessId, businessId)];
  if (search) conditions.push(ilike(invoicesTable.invoiceNumber, `%${search}%`));
  if (type) conditions.push(eq(invoicesTable.type, type));
  if (status) conditions.push(eq(invoicesTable.status, status));
  if (customerId) conditions.push(eq(invoicesTable.customerId, customerId));
  if (fromDate) conditions.push(gte(invoicesTable.invoiceDate, fromDate));
  if (toDate) conditions.push(lte(invoicesTable.invoiceDate, toDate));
  const invoices = await db.select().from(invoicesTable).where(and(...conditions))
    .limit(limit).offset((page - 1) * limit)
    .orderBy(desc(invoicesTable.createdAt));
  const [{ count: total }] = await db.select({ count: count() }).from(invoicesTable).where(and(...conditions));
  return res.json({ invoices: invoices.map(mapInvoice), total: Number(total) });
});

router.post("/", requireAuth, requireBusiness, validateBody(CreateInvoiceBody), books("invoice"), async (req: Req, res) => {
  const businessId = req.businessId;

  const { type, customerId, customerName: customCustomerName, customerGstin: customGstin, invoiceDate, dueDate, placeOfSupply, notes, items = [], tcsRate, repeatOf, clientRef } = req.body;

  // The app queued this invoice offline and is sending it again, perhaps because
  // the reply to the first send was lost. Hand back the one already made.
  if (clientRef) {
    const [already] = await db.select().from(invoicesTable)
      .where(and(eq(invoicesTable.businessId, businessId), eq(invoicesTable.clientRef, clientRef))).limit(1);
    if (already) return res.status(200).json({ invoice: mapInvoice(already) });
  }

  if (!invoiceDate) return res.status(400).json({ error: "invoiceDate required" });
  if (!customerId && !customCustomerName) return res.status(400).json({ error: "customerId or customerName required" });

  // Resolve customer info — support both registered and walk-in customers
  let resolvedCustomerId = customerId ? parseInt(customerId) : 0;
  let resolvedCustomerName = customCustomerName ?? "Walk-in Customer";
  let resolvedCustomerGstin = customGstin ?? null;

  if (customerId) {
    // Scoped to the caller's business. Without the businessId condition this
    // lookup resolved ANY customer on the platform and copied their name and
    // GSTIN onto the invoice, making invoice creation a read primitive over
    // every tenant's counterparties.
    const [customer] = await db.select().from(customersTable)
      .where(and(eq(customersTable.id, customerId), eq(customersTable.businessId, businessId)))
      .limit(1);
    // Fail loudly rather than silently falling back: the silent fallback is
    // what let the probe go unnoticed.
    if (!customer) return res.status(400).json({ error: "Unknown customer" });
    resolvedCustomerName = customer.name;
    resolvedCustomerGstin = customer.gstin ?? null;
  }

  // CGST+SGST or IGST, decided by the seller's state against the place of
  // supply. See `lib/gst.ts`: this used to treat a business with no state code
  // as being in state "", which made every local sale look inter-state.
  const [business] = await db.select().from(businessesTable).where(eq(businessesTable.id, businessId)).limit(1);
  const supply = resolveSupplyType(business, placeOfSupply);
  if (!supply.ok) return res.status(400).json({ error: supply.error });

  const gstCalc = calcGst(items, supply.isInterstate, tcsRate);

  // One transaction. Previously the invoice was inserted and then stock was
  // deducted in a loop of separate statements, so a failure part-way left an
  // invoice recorded against stock that was never decremented — and the
  // number allocation could succeed while the insert failed, leaving a gap.
  const invoice = await db.transaction(async (tx) => {
    const invoiceNumber = await nextInvoiceNumber(tx, businessId, invoiceDate);

    // Each line records which product it is, so cancelling or editing reverses
    // exactly this movement rather than re-matching by name against whatever the
    // catalog holds by then.
    const lines = await resolveLineProducts(tx, productsTable, eq, businessId, gstCalc.items);

    const [created] = await tx.insert(invoicesTable).values({
      businessId, invoiceNumber, type: type ?? "Tax Invoice", status: "unpaid",
      customerId: resolvedCustomerId, customerName: resolvedCustomerName,
      customerGstin: resolvedCustomerGstin, invoiceDate, dueDate, placeOfSupply,
      isInterstate: supply.isInterstate, notes, items: lines,
      subtotal: toColumn(gstCalc.subtotal), cgst: toColumn(gstCalc.cgst),
      sgst: toColumn(gstCalc.sgst), igst: toColumn(gstCalc.igst),
      totalGst: toColumn(gstCalc.totalGst), grandTotal: toColumn(gstCalc.grandTotal),
      roundOff: toColumn(gstCalc.roundOff), paidAmount: "0.00",
      tcsRate: String(gstCalc.tcsRate), tcsAmount: toColumn(gstCalc.tcsAmount),
      clientRef: clientRef ?? null,
    }).returning();

    // Goods leave on a sale, come back on a credit note, and do not move at all
    // for a proforma. Routed through the shared helper so an edit or a
    // cancellation can reverse exactly this movement.
    await applyStockMovement(tx, productsTable, eq, businessId, lines, stockDirectionFor(created.type));

    // Repeating a monthly invoice moves the "repeat" mark onto the new one, so
    // the dashboard asks again next month and not twice this month.
    if (repeatOf) {
      const moved = await tx.update(invoicesTable).set({ repeatMonthly: false })
        .where(and(eq(invoicesTable.id, repeatOf), eq(invoicesTable.businessId, businessId), eq(invoicesTable.repeatMonthly, true)))
        .returning({ id: invoicesTable.id });
      if (moved.length) {
        const [marked] = await tx.update(invoicesTable).set({ repeatMonthly: true }).where(eq(invoicesTable.id, created.id)).returning();
        return marked;
      }
    }

    return created;
  });

  return res.status(201).json({ invoice: mapInvoice(invoice) });
});

// PUT /invoices/:id/repeat — mark or unmark an invoice to repeat every month.
router.put("/:id/repeat", requireAuth, requireBusiness, validateParams(IdParam), validateBody(RepeatInvoiceBody), async (req: Req, res) => {
  const [row] = await db.update(invoicesTable).set({ repeatMonthly: req.body.repeatMonthly })
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, req.businessId))).returning();
  if (!row) return res.status(404).json({ error: "Not found" });
  return res.json(mapInvoice(row));
});

router.get("/:id", requireAuth, requireBusiness, validateParams(IdParam), async (req: Req, res) => {
  const businessId = req.businessId;
  const [invoice] = await db.select().from(invoicesTable).where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, businessId))).limit(1);
  if (!invoice) return res.status(404).json({ error: "Not found" });
  return res.json({
    ...mapInvoice(invoice),
    upi: await upiPayment(invoice),
    irnQr: invoice.irnSignedQr ? await QRCode.toDataURL(invoice.irnSignedQr, { margin: 1, width: 240, errorCorrectionLevel: "L" }) : null,
  });
});

/**
 * GET /invoices/:id/einvoice-json — the invoice as an e-invoice file for the
 * IRP's bulk upload (einvoice1.gst.gov.in). 400 lists what to fix first.
 */
router.get("/:id/einvoice-json", requireAuth, requireBusiness, validateParams(IdParam), async (req: Req, res) => {
  const [invoice] = await db.select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, req.businessId))).limit(1);
  if (!invoice) return res.status(404).json({ error: "Not found" });
  const [seller] = await db.select().from(businessesTable).where(eq(businessesTable.id, req.businessId)).limit(1);
  const [buyer] = await db.select().from(customersTable)
    .where(and(eq(customersTable.id, invoice.customerId), eq(customersTable.businessId, req.businessId))).limit(1);
  const out = buildEinvoiceJson({ seller: seller ?? {}, buyer: buyer ?? { name: invoice.customerName }, invoice: mapInvoice(invoice) });
  if (out.problems) return res.status(400).json({ error: `Fix these first: ${out.problems.join(" ")}`, problems: out.problems });
  res.setHeader("Content-Disposition", `attachment; filename="EINV_${invoice.invoiceNumber.replace(/[^\w-]+/g, "_")}.json"`);
  return res.json(out.json);
});

/** The invoice, its seller and buyer, as the e-invoice builder wants them. */
async function einvoiceFor(req: Req) {
  const [invoice] = await db.select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, req.businessId))).limit(1);
  if (!invoice) return null;
  const [seller] = await db.select().from(businessesTable).where(eq(businessesTable.id, req.businessId)).limit(1);
  const [buyer] = await db.select().from(customersTable)
    .where(and(eq(customersTable.id, invoice.customerId), eq(customersTable.businessId, req.businessId))).limit(1);
  return { invoice, out: buildEinvoiceJson({ seller: seller ?? {}, buyer: buyer ?? { name: invoice.customerName }, invoice: mapInvoice(invoice) }) };
}

const irpError = (res: any, err: unknown) => {
  if (err instanceof IrpError) return res.status(err.code === "NO_LOGIN" ? 409 : 502).json({ error: err.message, code: err.code });
  throw err;
};

/** POST /invoices/:id/irn/generate — register the invoice on the IRP and save the IRN it returns. */
router.post("/:id/irn/generate", requireAuth, requireBusiness, validateParams(IdParam), books("invoice"), async (req: Req, res) => {
  const found = await einvoiceFor(req);
  if (!found) return res.status(404).json({ error: "Not found" });
  if (found.invoice.irn) return res.status(409).json({ error: "This invoice already has an IRN." });
  if (found.out.problems) return res.status(400).json({ error: `Fix these first: ${found.out.problems.join(" ")}`, problems: found.out.problems });
  let r: any;
  try {
    r = await callIrp(req.businessId, IRP_PATHS.generate, found.out.json[0]);
  } catch (err) {
    // Already registered (perhaps from the portal, or a reply that was lost): take its IRN.
    const dup = duplicateIrn(err);
    if (!dup) return irpError(res, err);
    r = { Irn: dup.Irn, AckNo: dup.AckNo, AckDt: dup.AckDt, SignedQRCode: null };
  }
  const [row] = await db.update(invoicesTable)
    .set({ irn: String(r.Irn).toLowerCase(), irnAckNo: String(r.AckNo), irnAckDate: String(r.AckDt), irnSignedQr: r.SignedQRCode ?? null })
    .where(and(eq(invoicesTable.id, found.invoice.id), eq(invoicesTable.businessId, req.businessId))).returning();
  await recordAudit({ ...actorFrom(req), action: "invoice.irn_generated", targetType: "invoice", targetId: row.id, details: { irn: row.irn } });
  return res.json(mapInvoice(row));
});

/** POST /invoices/:id/irn/cancel — cancel the IRN on the IRP (within 24 hours of it) and clear it here. */
router.post("/:id/irn/cancel", requireAuth, requireBusiness, validateParams(IdParam), validateBody(CancelIrnBody), books("invoice"), async (req: Req, res) => {
  const [invoice] = await db.select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, req.businessId))).limit(1);
  if (!invoice) return res.status(404).json({ error: "Not found" });
  if (!invoice.irn) return res.status(409).json({ error: "This invoice has no IRN to cancel." });
  try {
    await callIrp(req.businessId, IRP_PATHS.cancel, { Irn: invoice.irn, CnlRsn: req.body.reason, CnlRem: req.body.remark });
  } catch (err) {
    return irpError(res, err);
  }
  const [row] = await db.update(invoicesTable).set({ irn: null, irnAckNo: null, irnAckDate: null, irnSignedQr: null })
    .where(and(eq(invoicesTable.id, invoice.id), eq(invoicesTable.businessId, req.businessId))).returning();
  await recordAudit({ ...actorFrom(req), action: "invoice.irn_cancelled", targetType: "invoice", targetId: row.id, details: { irn: invoice.irn, reason: req.body.reason, remark: req.body.remark } });
  return res.json(mapInvoice(row));
});

/** PUT /invoices/:id/irn — save (or clear) what the IRP returned for this invoice. */
router.put("/:id/irn", requireAuth, requireBusiness, validateParams(IdParam), validateBody(SaveIrnBody), books("invoice"), async (req: Req, res) => {
  const body = req.body;
  const set = body.irn === null
    ? { irn: null, irnAckNo: null, irnAckDate: null, irnSignedQr: null }
    : { irn: body.irn.toLowerCase(), irnAckNo: body.ackNo, irnAckDate: body.ackDate, irnSignedQr: body.signedQr || null };
  const [row] = await db.update(invoicesTable).set(set)
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, req.businessId))).returning();
  if (!row) return res.status(404).json({ error: "Not found" });
  await recordAudit({ ...actorFrom(req), action: body.irn === null ? "invoice.irn_cleared" : "invoice.irn_saved", targetType: "invoice", targetId: row.id, details: { irn: set.irn } });
  return res.json(mapInvoice(row));
});

/**
 * A UPI pay link and its QR for what is still due, when the business has a UPI
 * ID: any UPI app scans it with the payee, amount and invoice number filled in.
 */
export async function upiPayment(invoice: any) {
  const due = dec(invoice.grandTotal).minus(dec(invoice.paidAmount));
  if (invoice.status === "cancelled" || due.lessThanOrEqualTo(0)) return null;
  const [business] = await db.select({ name: businessesTable.name, upiId: businessesTable.upiId })
    .from(businessesTable).where(eq(businessesTable.id, invoice.businessId)).limit(1);
  if (!business?.upiId) return null;
  const q = new URLSearchParams({ pa: business.upiId, pn: business.name, am: paise(due).toFixed(2), cu: "INR", tn: `Invoice ${invoice.invoiceNumber}` });
  const link = `upi://pay?${q.toString().replace(/\+/g, "%20")}`;
  return { link, amount: toJson(due), qr: await QRCode.toDataURL(link, { margin: 1, width: 240 }) };
}

const IST_MS = 5.5 * 3600_000;
const DAY_MS = 86_400_000;
const INVOICE_EMAIL_DAILY_LIMIT = Number(process.env["INVOICE_EMAIL_DAILY_LIMIT"] ?? 100);

// POST /invoices/:id/email — send the invoice summary to the customer.
router.post("/:id/email", requireAuth, requireBusiness, validateParams(IdParam), validateBody(EmailInvoiceBody), async (req: Req, res) => {
  const [invoice] = await db.select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, req.businessId))).limit(1);
  if (!invoice) return res.status(404).json({ error: "Not found" });
  if (invoice.status === "cancelled") return res.status(409).json({ error: "A cancelled invoice cannot be sent." });
  let to: string | null | undefined = req.body.to;
  if (!to && invoice.customerId) {
    const [c] = await db.select({ email: customersTable.email }).from(customersTable)
      .where(and(eq(customersTable.id, invoice.customerId), eq(customersTable.businessId, req.businessId))).limit(1);
    to = c?.email;
  }
  if (!to) return res.status(400).json({ error: "This customer has no email address. Add one to the customer, or enter it here." });
  // Every send goes out from the platform's own mailbox, so a daily cap per
  // business keeps one account from using it to spam. Counted from the audit
  // log, which records each send; the day is the Indian one.
  const istMidnight = new Date(Math.floor((Date.now() + IST_MS) / DAY_MS) * DAY_MS - IST_MS);
  const [{ sent }] = await db.select({ sent: count() }).from(auditLogTable).where(and(
    eq(auditLogTable.businessId, req.businessId), eq(auditLogTable.action, "invoice.emailed"), gte(auditLogTable.createdAt, istMidnight)));
  if (Number(sent) >= INVOICE_EMAIL_DAILY_LIMIT) {
    return res.status(429).json({ error: `You've emailed ${INVOICE_EMAIL_DAILY_LIMIT} invoices today, the daily limit. It resets at midnight.`, code: "email_limit" });
  }
  const [business] = await db.select({ name: businessesTable.name }).from(businessesTable).where(eq(businessesTable.id, req.businessId)).limit(1);
  const upi = await upiPayment(invoice);
  const money = (v: unknown) => paise(dec(v)).toFixed(2);
  const items = (invoice.items as any[]).map((i) => ({ description: String(i.description ?? i.productName ?? "Item"), quantity: i.quantity, amount: money(i.totalAmount ?? 0) }));
  try {
    await mailer.send(invoiceMessage(to, {
      business: business?.name ?? "", number: invoice.invoiceNumber, date: invoice.invoiceDate, dueDate: invoice.dueDate,
      customer: invoice.customerName, total: money(invoice.grandTotal),
      balance: money(dec(invoice.grandTotal).minus(dec(invoice.paidAmount))), items, upiLink: upi?.link,
    }));
  } catch (err) {
    logger.error({ ...describeMailError(err), invoiceId: invoice.id }, "Could not email invoice");
    return res.status(502).json({ error: "The email could not be sent. Try again in a few minutes." });
  }
  await recordAudit({ ...actorFrom(req), action: "invoice.emailed", targetType: "invoice", targetId: invoice.id, businessId: req.businessId, details: { to } });
  return res.json({ success: true, to });
});

router.patch("/:id", requireAuth, requireBusiness, validateParams(IdParam), validateBody(UpdateInvoiceBody), books("invoice"), async (req: Req, res) => {
  const businessId = req.businessId;
  // `isInterstate` is deliberately not read from the body. It decides whether
  // the customer may claim IGST or CGST+SGST credit, so it is the server's to
  // derive from the place of supply — a client that could assert it could
  // mis-state the tax head on an invoice that still totals correctly.
  const { type, customerId, invoiceDate, dueDate, placeOfSupply, notes, items, tcsRate } = req.body;

  // An issued invoice is a tax document. Once it is cancelled it is final, and
  // once money has been recorded against it the figures it was paid against
  // cannot move — an edit could drop the total below what was received, and
  // silently rewrite what a customer was told they owe. Notes and the due date
  // are not part of that, so they stay editable. To correct a paid invoice,
  // cancel it (which reverses the receipts) or issue a credit note.
  const editsFigures = Boolean(
    type || customerId || invoiceDate || placeOfSupply !== undefined || items || tcsRate !== undefined,
  );

  // Everything below is computed from the row as it is *under the lock*. This
  // used to read the invoice first, build the update from that snapshot, and
  // only then lock and write: two concurrent edits — one resending the lines, the
  // other moving the place of supply — each priced from the same old lines, and
  // the second silently re-split the first's.
  const outcome = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(invoicesTable)
      .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, businessId)))
      .for("update")
      .limit(1);
    if (!locked) return { kind: "missing" as const };

    const blocked = invoiceEditBlock(locked, editsFigures);
    if (blocked) return { kind: "reject" as const, status: 409, error: blocked };

    const [business] = await tx.select().from(businessesTable).where(eq(businessesTable.id, businessId)).limit(1);
    const effectivePlace = placeOfSupply !== undefined ? placeOfSupply : locked.placeOfSupply;
    const supply = resolveSupplyType(business, effectivePlace);
    if (!supply.ok) return { kind: "reject" as const, status: 400, error: supply.error };

    const updates: any = {};
    if (type) updates.type = type;
    if (dueDate !== undefined) updates.dueDate = dueDate;
    if (placeOfSupply !== undefined) updates.placeOfSupply = placeOfSupply;
    if (notes !== undefined) updates.notes = notes;

    // Changing the customer or the date is applied whether or not the lines are
    // being resent. Both used to sit inside the recompute branch below, so
    // `PATCH {"customerId": 7}` on its own returned 200 having changed nothing —
    // and a date change silently failed to move the invoice into the financial
    // year that drives GSTR-1 period selection.
    if (customerId) {
      const [customer] = await tx.select().from(customersTable)
        .where(and(eq(customersTable.id, customerId), eq(customersTable.businessId, businessId)))
        .limit(1);
      if (!customer) return { kind: "reject" as const, status: 400, error: "Unknown customer" };
      updates.customerId = customer.id;
      updates.customerName = customer.name;
      updates.customerGstin = customer.gstin ?? null;
    }
    if (invoiceDate) updates.invoiceDate = invoiceDate;

    // Recompute when the lines change, and also when the supply type does —
    // moving the place of supply across a state line changes which tax applies to
    // lines nobody edited, and leaving the stored split alone would keep charging
    // the old one.
    const supplyTypeChanged = supply.isInterstate !== locked.isInterstate;
    const linesToPrice = items ?? (supplyTypeChanged || tcsRate !== undefined ? (locked.items as any[]) : null);
    if (linesToPrice) {
      const gstCalc = calcGst(linesToPrice, supply.isInterstate, tcsRate ?? locked.tcsRate);
      Object.assign(updates, { tcsRate: String(gstCalc.tcsRate), tcsAmount: toColumn(gstCalc.tcsAmount) });
      const lines = await resolveLineProducts(tx, productsTable, eq, businessId, gstCalc.items);
      Object.assign(updates, { items: lines, subtotal: toColumn(gstCalc.subtotal), cgst: toColumn(gstCalc.cgst), sgst: toColumn(gstCalc.sgst), igst: toColumn(gstCalc.igst), totalGst: toColumn(gstCalc.totalGst), grandTotal: toColumn(gstCalc.grandTotal), roundOff: toColumn(gstCalc.roundOff), isInterstate: supply.isInterstate });
    }

    // A request that changes nothing is not an error, but `set({})` is invalid SQL.
    if (Object.keys(updates).length === 0) return { kind: "updated" as const, invoice: locked };

    // Goods move when the lines change, and also when the type does — a tax
    // invoice turned into a credit note changes which way the same goods go. A
    // re-split for a changed place of supply rewrites the same quantities, so
    // reversing and reapplying it would net to nothing and is skipped.
    const before = stockDirectionFor(locked.type);
    const after = stockDirectionFor(updates.type ?? locked.type);
    if (items || before !== after) {
      await applyStockChanges(tx, productsTable, eq, businessId, [
        { lines: locked.items as any[], direction: -before },
        { lines: (updates.items ?? locked.items) as any[], direction: after },
      ]);
    }

    const [updated] = await tx.update(invoicesTable).set(updates)
      .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, businessId)))
      .returning();
    return { kind: "updated" as const, invoice: updated };
  });

  if (outcome.kind === "missing") return res.status(404).json({ error: "Not found" });
  if (outcome.kind === "reject") return res.status(outcome.status).json({ error: outcome.error });
  return res.json(mapInvoice(outcome.invoice));
});

/**
 * Invoices are never deleted. The number was allocated from a gapless statutory
 * series and is on the customer's copy; removing the row leaves a hole in the
 * series that cannot be explained, and takes any payments recorded against it
 * out from under their invoice. Cancelling keeps the number and the history,
 * takes the invoice out of every total, and puts its goods back in stock.
 */
router.delete("/:id", requireAuth, requireBusiness, validateParams(IdParam), books("invoice"), async (req: Req, res) => {
  const businessId = req.businessId;
  const [existing] = await db.select({ id: invoicesTable.id }).from(invoicesTable)
    .where(and(eq(invoicesTable.id, req.validatedParams.id), eq(invoicesTable.businessId, businessId)))
    .limit(1);
  if (!existing) return res.status(404).json({ error: "Not found" });
  return res.status(409).json({
    error: "An issued invoice cannot be deleted. Cancel it instead, so its number stays on record.",
  });
});

router.patch("/:id/status", requireAuth, requireBusiness, validateParams(IdParam), validateBody(UpdateInvoiceStatusBody), books("invoice"), async (req: Req, res) => {
  const businessId = req.businessId;
  const { paymentStatus, status, paidAmount, mode, referenceNumber } = req.body;
  const newStatus = paymentStatus ?? status;
  const cancelling = newStatus === "cancelled";

  if (cancelling && paidAmount !== undefined) {
    return res.status(400).json({ error: "A cancelled invoice has nothing paid; omit paidAmount." });
  }

  // Everything that changes what has been paid goes through `settleInvoice`,
  // which locks the row, keeps the amount inside 0..grandTotal, derives the
  // status from it and writes the ledger entry. Marking an invoice paid used to
  // set the status alone, then the amount, then a receipt, none of it atomic.
  const result = await db.transaction(async (tx) => {
    const settled = await settleInvoice(
      tx, businessId, req.validatedParams.id,
      (invoice) => {
        const grandTotal = dec(invoice.grandTotal);
        let target: Decimal;
        if (paidAmount !== undefined) target = dec(paidAmount);
        else if (newStatus === "paid") target = grandTotal;
        else if (newStatus === "unpaid") target = dec(0);
        else if (newStatus === "partial") {
          return { error: "State the amount received to mark an invoice partly paid." };
        } else target = dec(invoice.paidAmount);

        // The status is a description of the amount, not a second input. Taking
        // both at face value let an invoice read "paid" with its balance due.
        const implied = deriveStatus(target, grandTotal, newStatus);
        if (newStatus && newStatus !== implied) {
          return {
            error: `An amount paid of ${target.toFixed(2)} makes this invoice '${implied}', not '${newStatus}'.`,
          };
        }
        return { target };
      },
      { mode, referenceNumber },
      { cancel: cancelling, requestedStatus: newStatus },
    );

    // Cancelling un-sells the goods, exactly once: a cancelled invoice is final,
    // so this cannot run twice for the same invoice.
    if (settled.ok && cancelling) {
      await applyStockMovement(
        tx, productsTable, eq, businessId, settled.invoice.items as any[], -stockDirectionFor(settled.invoice.type),
      );
    }
    return settled;
  });

  if (!result.ok) return res.status(result.status).json({ error: result.error });
  return res.json(mapInvoice(result.invoice));
});

export default router;
