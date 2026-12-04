/**
 * Sending mail.
 *
 * There is exactly one thing this sends today — the two registration outcomes —
 * and the interface is deliberately no larger than that. Both messages exist
 * because the HTTP response to `POST /auth/register` must not reveal whether an
 * address already has an account, so the answer travels by email instead.
 *
 * The two messages are the whole point of the design, so they are written here
 * next to each other rather than in a template directory: whoever changes one
 * should be looking at the other, because the pair only works if neither can be
 * inferred from the HTTP response.
 */

import fs from "node:fs";
import nodemailer, { type Transporter } from "nodemailer";
import { config } from "./config";
import { logger } from "./logger";
import { describeMailError } from "./mail-errors";

export interface Message {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: Message): Promise<void>;
  /** Check that the transport can be reached and authenticated, without sending. */
  verify?(): Promise<void>;
}

/**
 * Writes the message to the log instead of sending it.
 *
 * Only reachable with NODE_ENV=development — `config.ts` refuses to start
 * otherwise — because a transport that "sends" mail by printing it would make
 * registration silently undeliverable, and print a live credential while doing
 * it.
 */
class LogMailer implements Mailer {
  async send(message: Message): Promise<void> {
    logger.info(
      { to: message.to, subject: message.subject },
      "Mail (development transport — not actually sent)",
    );
  }
}

/**
 * Appends each message to a file as one JSON object per line.
 *
 * For the integration suite, which needs to read a verification link and has no
 * mail server. Using this rather than the log transport lets the suite run the
 * server with NODE_ENV=production — so what it tests is the configuration that
 * ships, not a development variant of it.
 */
class FileMailer implements Mailer {
  constructor(private readonly path: string) {}

  async send(message: Message): Promise<void> {
    await fs.promises.appendFile(this.path, JSON.stringify({ ...message, at: new Date().toISOString() }) + "\n");
  }
}

class SmtpMailer implements Mailer {
  private readonly transport: Transporter;

  constructor(private readonly url: string, private readonly from: string) {
    // Bounded, so a mail server that accepts the connection and then says nothing
    // fails in seconds rather than holding the request (and a database connection)
    // open for nodemailer's two-minute defaults.
    this.transport = nodemailer.createTransport({
      url,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
  }

  async verify(): Promise<void> {
    await this.transport.verify();
  }

  async send(message: Message): Promise<void> {
    await this.transport.sendMail({
      from: this.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    });
  }
}

function selectMailer(): Mailer {
  switch (config.mail.kind) {
    case "smtp": return new SmtpMailer(config.mail.url, config.mail.from);
    case "file": return new FileMailer(config.mail.path);
    case "log": return new LogMailer();
  }
}

export const mailer: Mailer = selectMailer();

export { describeMailError };

function smtpSettingName(): string {
  return config.isDevelopment ? "SMTP_URL" : "PRODUCTION_SMTP_URL";
}

/** Where SMTP is pointed, without credentials or the URL, so a typo is visible in the log. */
function describeSmtpTarget(url: string, settingName: string): Record<string, unknown> {
  try {
    const u = new URL(url);
    if (u.protocol !== "smtp:" && u.protocol !== "smtps:") {
      return { problem: `${settingName} must use smtp:// or smtps://` };
    }
    const secure = u.protocol === "smtps:";
    return {
      host: u.hostname,
      port: u.port || (secure ? "465" : "587 (default for smtp://)"),
      secure,
      authenticated: Boolean(u.username),
    };
  } catch {
    return { problem: `${settingName} is not a valid SMTP URL (value not logged)` };
  }
}

/**
 * Check the mail transport once at startup and say plainly whether it works.
 *
 * Registration and administrator invitations are delivered by email, and a
 * delivery failure is invisible to the person using the app — registration
 * answers "check your email" either way, by design. Without this, a wrong
 * password or blocked port surfaces only as mail that never arrives. Not fatal:
 * a mail outage at boot must not become an API outage.
 */
export async function checkMailTransport(): Promise<void> {
  if (config.mail.kind !== "smtp") {
    logger.info({ transport: config.mail.kind }, "Mail transport is not SMTP; skipping the connectivity check");
    return;
  }
  const target = describeSmtpTarget(config.mail.url, smtpSettingName());
  try {
    await mailer.verify?.();
    logger.info(
      { ...target, from: config.mail.from },
      "SMTP connection verified (this checks the server and login, not that the sender address is allowed)",
    );
  } catch (err) {
    logger.error(
      { ...target, from: config.mail.from, ...describeMailError(err, smtpSettingName()) },
      "SMTP check failed: registration and administrator invitation emails will not be delivered",
    );
  }
}

/**
 * Sent when the address is free: here is the link that finishes your signup.
 */
/**
 * The name the person typed is deliberately not used. It is mailed to the
 * *address they typed*, which need not be theirs, so anything of theirs placed
 * in the message — even with line breaks stripped — lets a stranger put words of
 * their choosing in an email that arrives from our own domain.
 */
export function verificationMessage(to: string, link: string): Message {
  return {
    to,
    subject: "Confirm your Billing Pilot account",
    text: [
      "Hello,",
      "",
      "Someone — we hope you — asked to create a Billing Pilot account with this",
      "address. Open the link below to finish setting it up and choose a password:",
      "",
      link,
      "",
      "The link works once and expires in 24 hours.",
      "",
      "If this was not you, ignore this message. No account has been created and",
      "nothing will happen.",
    ].join("\n"),
  };
}

/**
 * Sent when the address is already registered.
 *
 * Deliberately contains no link and creates nothing. Its only job is to make
 * the taken-address case produce the *same* HTTP response as the free one while
 * still telling the person who actually owns the mailbox what happened — which
 * is also a useful warning that someone is probing for their account.
 */
export function alreadyRegisteredMessage(to: string): Message {
  return {
    to,
    subject: "Someone tried to register your Billing Pilot address",
    text: [
      "Hello,",
      "",
      "Someone asked to create a Billing Pilot account using this address, but it",
      "already has one. No second account was created and nothing has changed.",
      "",
      "If this was you, sign in as usual — or use the password reset if you have",
      "forgotten which password you set.",
      "",
      "If it was not you, someone may be checking whether you have an account",
      "here. Your account is unaffected, but it is worth making sure the password",
      "on it is one you do not use anywhere else.",
    ].join("\n"),
  };
}

/** Sent to an invited administrator so they can set their own password. */
export function adminInvitationMessage(to: string, link: string): Message {
  return {
    to,
    subject: "Set up your Billing Pilot administrator account",
    text: [
      "Hello,",
      "",
      "You have been invited to manage users in Billing Pilot.",
      "Open the one-time link below to choose a password and activate your account:",
      "",
      link,
      "",
      "The link expires in 24 hours and can only be used once.",
      "If you were not expecting this invitation, you can ignore this email.",
    ].join("\n"),
  };
}

/** A password reset link for an existing account. */
export function passwordResetMessage(to: string, link: string): Message {
  return {
    to,
    subject: "Reset your Billing Pilot password",
    text: [
      "Hello,",
      "",
      "Someone, we hope you, asked to reset the password for this Billing Pilot",
      "account. Open the link below to choose a new one:",
      "",
      link,
      "",
      "The link works once and expires in 30 minutes. Resetting signs you out on",
      "every device.",
      "",
      "If this was not you, ignore this message. Your password has not changed.",
    ].join("\n"),
  };
}

/** Many failed sign-ins on one account, from anywhere, within a day. */
export function failedSignInsMessage(to: string, failures: number): Message {
  return {
    to,
    subject: "Failed sign-ins on your Billing Pilot account",
    text: [
      "Hello,",
      "",
      `There have been ${failures} failed attempts to sign in to this Billing Pilot`,
      "account in the last day. If that was you, there is nothing to do.",
      "",
      "If it was not, someone may be guessing your password. Change it in",
      "Settings > Security, and turn on two-factor sign-in there so a password",
      "alone is not enough.",
    ].join("\n"),
  };
}

/** An invoice summary sent to the customer, with a UPI link when something is due. */
export function invoiceMessage(to: string, inv: {
  business: string; number: string; date: string; dueDate?: string | null;
  customer: string; total: string; balance: string; items: { description: string; quantity: unknown; amount: string }[];
  upiLink?: string | null;
}): Message {
  return {
    to,
    subject: `Invoice ${inv.number} from ${inv.business}`,
    text: [
      `Dear ${inv.customer},`,
      "",
      `Please find the details of invoice ${inv.number} dated ${inv.date} from ${inv.business}.`,
      "",
      ...inv.items.map((i) => `  ${i.description} x ${i.quantity}: Rs ${i.amount}`),
      "",
      `Total: Rs ${inv.total}`,
      `Balance due: Rs ${inv.balance}${inv.dueDate ? ` (due by ${inv.dueDate})` : ""}`,
      ...(inv.upiLink ? ["", "Pay by UPI from your phone:", inv.upiLink] : []),
      "",
      `Thank you for your business.`,
      inv.business,
    ].join("\n"),
  };
}

/** A gentle reminder for an overdue invoice, sent weekly when the business turns it on. */
export function paymentReminderMessage(to: string, r: {
  business: string; customer: string; number: string; date: string; dueDate: string; balance: string; upiLink?: string | null; replyTo?: string | null;
}): Message {
  return {
    to,
    subject: `Payment reminder: invoice ${r.number} from ${r.business}`,
    text: [
      `Dear ${r.customer},`,
      "",
      `This is a reminder that invoice ${r.number} dated ${r.date} from ${r.business} has Rs ${r.balance} due since ${r.dueDate}.`,
      ...(r.upiLink ? ["", "Pay by UPI from your phone:", r.upiLink] : []),
      "",
      r.replyTo ? `If you have already paid, please let us know at ${r.replyTo}.` : "If you have already paid, please ignore this message.",
      "",
      r.business,
    ].join("\n"),
  };
}

/**
 * Send without letting a mail failure change what the caller returns.
 *
 * Registration must answer identically in both cases, and that has to hold when
 * the mail server is down too: if a delivery failure turned into a 500 on one
 * path and a 202 on the other, the outage would reopen the very oracle this
 * closes. The failure is logged loudly instead.
 */
export async function sendQuietly(message: Message): Promise<void> {
  try {
    await mailer.send(message);
  } catch (err) {
    logger.error(
      { ...describeMailError(err, smtpSettingName()), subject: message.subject },
      "Could not send mail",
    );
  }
}
