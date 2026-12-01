@file:OptIn(ExperimentalMaterial3Api::class)

package com.dailywage.app

import android.app.DatePickerDialog
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.io.File
import java.time.LocalDate
import java.time.YearMonth
import java.time.format.DateTimeFormatter

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = Store(File(filesDir, "data.json")) { assets.open("seed.json").bufferedReader().readText() }
        setContent { MaterialTheme { App(store) } }
    }
}

sealed interface Screen {
    data object Works : Screen
    data object Roles : Screen
    data class WorkPage(val id: String) : Screen
    data class WorkerPage(val workId: String, val workerId: String) : Screen
}

@Composable
fun App(s: Store) {
    var screen by remember { mutableStateOf<Screen>(Screen.Works) }
    BackHandler(screen != Screen.Works) {
        screen = (screen as? Screen.WorkerPage)?.let { Screen.WorkPage(it.workId) } ?: Screen.Works
    }
    when (val c = screen) {
        Screen.Works -> WorksScreen(s, open = { screen = Screen.WorkPage(it) }, roles = { screen = Screen.Roles })
        Screen.Roles -> RolesScreen(s) { screen = Screen.Works }
        is Screen.WorkPage -> WorkScreen(s, c.id, back = { screen = Screen.Works }) { screen = Screen.WorkerPage(c.id, it) }
        is Screen.WorkerPage -> WorkerScreen(s, c.workId, c.workerId) { screen = Screen.WorkPage(c.workId) }
    }
}

private val dayFmt = DateTimeFormatter.ofPattern("EEE, d MMM yyyy")
private val monthFmt = DateTimeFormatter.ofPattern("MMMM yyyy")

@Composable
fun WorksScreen(s: Store, open: (String) -> Unit, roles: () -> Unit) {
    var adding by remember { mutableStateOf(false) }
    val month = LocalDate.now().toString().take(7)
    Page("Works", back = null, actions = { TextButton(roles) { Text("Roles & wages") } }, fab = { adding = true }) {
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(s.works, key = { it.id }) { w ->
                OutlinedCard(Modifier.fillMaxWidth().clickable { open(w.id) }) {
                    Column(Modifier.padding(16.dp)) {
                        Text(w.name, style = MaterialTheme.typography.titleMedium)
                        Text("${w.workers.size} workers · this month ₹${w.workers.sumOf { it.wage(s.roles, month) }.fmt()}")
                    }
                }
            }
        }
    }
    if (adding) NameDialog("New work", "Add work", "", { adding = false }) { s.saveWorks(s.works + Work(newId(), it)); adding = false }
}

@Composable
fun WorkScreen(s: Store, id: String, back: () -> Unit, openWorker: (String) -> Unit) {
    val work = s.works.find { it.id == id } ?: return
    var date by remember { mutableStateOf(LocalDate.now()) }
    var adding by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    val ctx = LocalContext.current
    val day = date.toString()
    val month = day.take(7)

    Page(work.name, back, actions = {
        IconButton({ renaming = true }) { Icon(Icons.Default.Edit, "Rename work") }
        IconButton({ deleting = true }) { Icon(Icons.Default.Delete, "Delete work") }
    }, fab = { adding = true }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton({ date = date.minusDays(1) }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Previous day") }
            TextButton({
                DatePickerDialog(ctx, { _, y, m, d -> date = LocalDate.of(y, m + 1, d) },
                    date.year, date.monthValue - 1, date.dayOfMonth).show()
            }, Modifier.weight(1f)) { Text(date.format(dayFmt)) }
            IconButton({ date = date.plusDays(1) }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, "Next day") }
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("${date.format(monthFmt)}: ₹${work.workers.sumOf { it.wage(s.roles, month) }.fmt()}",
                Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
            TextButton({
                s.updateWork(id) { w -> w.copy(workers = w.workers.map { if (it.marks[day] == null) it.mark(day, PRESENT) else it }) }
            }) { Text("Mark rest present") }
        }
        HorizontalDivider()
        LazyColumn {
            items(work.workers, key = { it.id }) { k ->
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).clickable { openWorker(k.id) }) {
                        Text(k.name, style = MaterialTheme.typography.titleMedium)
                        Text("${k.role} · ${k.days(month).fmt()} days · ₹${k.wage(s.roles, month).fmt()}",
                            style = MaterialTheme.typography.bodySmall)
                    }
                    listOf(PRESENT, HALF, ABSENT).forEach { m ->
                        FilterChip(
                            selected = k.marks[day] == m,
                            onClick = { s.updateWorker(id, k.id) { it.mark(day, if (it.marks[day] == m) null else m) } },
                            label = { Text(m) },
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                }
                HorizontalDivider()
            }
        }
    }

    if (adding) WorkerDialog(s.roles, null, { adding = false }) { name, role ->
        s.updateWork(id) { it.copy(workers = it.workers + Worker(newId(), name, role)) }; adding = false
    }
    if (renaming) NameDialog("Rename work", "Rename work", work.name, { renaming = false }) { n ->
        s.updateWork(id) { it.copy(name = n) }; renaming = false
    }
    if (deleting) ConfirmDialog("Delete ${work.name} and all its attendance?", "Delete work", { deleting = false }) {
        s.saveWorks(s.works.filter { it.id != id }); back()
    }
}

@Composable
fun WorkerScreen(s: Store, workId: String, workerId: String, back: () -> Unit) {
    val k = s.works.find { it.id == workId }?.workers?.find { it.id == workerId } ?: return
    var editing by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    val rate = s.roles.find { it.name == k.role }?.wage ?: 0.0
    val months = k.marks.keys.map { it.take(7) }.distinct().sortedDescending()

    Page(k.name, back, actions = {
        IconButton({ editing = true }) { Icon(Icons.Default.Edit, "Edit worker") }
        IconButton({ deleting = true }) { Icon(Icons.Default.Delete, "Delete worker") }
    }) {
        Text("${k.role} · ₹${rate.fmt()}/day")
        Text("Total: ${k.days().fmt()} days · ₹${k.wage(s.roles).fmt()}", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(8.dp))
        LazyColumn {
            items(months) { m ->
                val marks = k.marks.filterKeys { it.startsWith(m) }.values
                ListItem(
                    headlineContent = { Text(YearMonth.parse(m).format(monthFmt)) },
                    supportingContent = {
                        Text("P ${marks.count { it == PRESENT }} · H ${marks.count { it == HALF }} · A ${marks.count { it == ABSENT }}")
                    },
                    trailingContent = { Text("₹${k.wage(s.roles, m).fmt()}") },
                )
                HorizontalDivider()
            }
        }
    }

    if (editing) WorkerDialog(s.roles, k, { editing = false }) { n, r ->
        s.updateWorker(workId, workerId) { it.copy(name = n, role = r) }; editing = false
    }
    if (deleting) ConfirmDialog("Delete ${k.name} and their attendance?", "Delete worker", { deleting = false }) {
        s.updateWork(workId) { w -> w.copy(workers = w.workers.filter { it.id != workerId }) }; back()
    }
}

@Composable
fun RolesScreen(s: Store, back: () -> Unit) {
    var editing by remember { mutableStateOf<Role?>(null) }
    var adding by remember { mutableStateOf(false) }
    Page("Roles & daily wages", back, fab = { adding = true }) {
        LazyColumn {
            items(s.roles, key = { it.name }) { r ->
                ListItem(
                    headlineContent = { Text(r.name) },
                    trailingContent = { Text("₹${r.wage.fmt()}/day") },
                    modifier = Modifier.clickable { editing = r },
                )
                HorizontalDivider()
            }
        }
    }
    val names = s.roles.map { it.name }.toSet()
    if (adding) RoleDialog(null, names, { adding = false }) { s.saveRole(null, it); adding = false }
    editing?.let { r -> RoleDialog(r, names - r.name, { editing = null }) { s.saveRole(r.name, it); editing = null } }
}

// ---- shared pieces ----

@Composable
fun Page(
    title: String,
    back: (() -> Unit)?,
    actions: @Composable RowScope.() -> Unit = {},
    fab: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title) },
                navigationIcon = { if (back != null) IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
                actions = actions,
            )
        },
        floatingActionButton = { if (fab != null) FloatingActionButton(fab) { Icon(Icons.Default.Add, "Add") } },
    ) { pad -> Column(Modifier.padding(pad).padding(horizontal = 16.dp).fillMaxSize(), content = content) }
}

@Composable
fun NameDialog(title: String, action: String, initial: String, onDismiss: () -> Unit, onOk: (String) -> Unit) {
    var name by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true) },
        confirmButton = { PrimaryButton(action, if (name.isBlank()) "Enter a name first" else null) { onOk(name.trim()) } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun WorkerDialog(roles: List<Role>, initial: Worker?, onDismiss: () -> Unit, onOk: (String, String) -> Unit) {
    var name by remember { mutableStateOf(initial?.name ?: "") }
    var role by remember { mutableStateOf(initial?.role ?: roles.firstOrNull()?.name ?: "") }
    var open by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (initial == null) "Add worker" else "Edit worker") },
        text = {
            Column {
                OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true)
                Spacer(Modifier.height(8.dp))
                Box {
                    OutlinedButton({ open = true }) { Text(role.ifEmpty { "Choose role" }) }
                    DropdownMenu(open, { open = false }) {
                        roles.forEach { r ->
                            DropdownMenuItem(text = { Text("${r.name} · ₹${r.wage.fmt()}") }, onClick = { role = r.name; open = false })
                        }
                    }
                }
            }
        },
        confirmButton = {
            val reason = when { name.isBlank() -> "Enter the worker's name first"; role.isEmpty() -> "Add a role first"; else -> null }
            PrimaryButton(if (initial == null) "Add worker" else "Save worker", reason) { onOk(name.trim(), role) }
        },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun RoleDialog(initial: Role?, taken: Set<String>, onDismiss: () -> Unit, onOk: (Role) -> Unit) {
    var name by remember { mutableStateOf(initial?.name ?: "") }
    var wage by remember { mutableStateOf(initial?.wage?.fmt() ?: "") }
    val w = wage.toDoubleOrNull()
    val dup = name.trim() in taken
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (initial == null) "Add role" else "Edit role") },
        text = {
            Column {
                OutlinedTextField(name, { name = it }, label = { Text("Role") }, singleLine = true,
                    isError = dup, supportingText = { if (dup) Text("Role already exists") })
                OutlinedTextField(wage, { wage = it }, label = { Text("Daily wage (₹)") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
            }
        },
        confirmButton = {
            val reason = when {
                name.isBlank() -> "Name the role first"
                dup -> "That role already exists"
                w == null || w < 0 -> "Enter the daily wage first"
                else -> null
            }
            PrimaryButton(if (initial == null) "Add role" else "Save role", reason) { onOk(Role(name.trim(), w!!)) }
        },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun ConfirmDialog(message: String, action: String, onDismiss: () -> Unit, onOk: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        text = { Text(message) },
        confirmButton = { PrimaryButton(action, null, onOk) },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

/** The one filled button in a dialog. A disabled button shows why instead of its action. */
@Composable
fun PrimaryButton(action: String, disabledReason: String?, onClick: () -> Unit) {
    Button(onClick, Modifier.heightIn(min = 44.dp), enabled = disabledReason == null) { Text(disabledReason ?: action) }
}
