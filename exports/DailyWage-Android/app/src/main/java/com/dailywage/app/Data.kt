package com.dailywage.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.UUID

data class Role(val name: String, val wage: Double)

/** marks: ISO date ("2026-11-30") -> PRESENT / HALF / ABSENT */
data class Worker(val id: String, val name: String, val role: String, val marks: Map<String, String> = emptyMap())

data class Work(val id: String, val name: String, val workers: List<Worker> = emptyList())

const val PRESENT = "P"
const val HALF = "H"
const val ABSENT = "A"

fun dayValue(mark: String?) = when (mark) { PRESENT -> 1.0; HALF -> 0.5; else -> 0.0 }

/** prefix filters by date: "" = all time, "2026-11" = one month. */
fun Worker.days(prefix: String = "") = marks.filterKeys { it.startsWith(prefix) }.values.sumOf(::dayValue)

// ponytail: uses the role's current rate for all past days; store rate per mark if wages change mid-work.
fun Worker.wage(roles: List<Role>, prefix: String = "") =
    days(prefix) * (roles.find { it.name == role }?.wage ?: 0.0)

fun Worker.mark(day: String, m: String?) = copy(marks = if (m == null) marks - day else marks + (day to m))

fun Double.fmt(): String = if (this % 1.0 == 0.0) toLong().toString() else String.format(Locale.US, "%.1f", this)

fun newId() = UUID.randomUUID().toString()

/** All app data in one JSON file, rewritten atomically on every change. */
// ponytail: whole-file save on main thread; move to Room if data grows to thousands of workers.
class Store(private val file: File, seed: () -> String) {
    var roles by mutableStateOf(listOf<Role>()); private set
    var works by mutableStateOf(listOf<Work>()); private set

    private val bak = File(file.path + ".bak")

    init {
        // Corrupt main file → fall back to the previous good copy; neither exists → first launch.
        val text = listOf(file, bak).filter { it.exists() }.map { it.readText() }
            .firstOrNull { runCatching { JSONObject(it) }.isSuccess } ?: seed()
        load(text)
    }

    fun saveWorks(w: List<Work>) { works = w; save() }

    fun updateWork(id: String, f: (Work) -> Work) = saveWorks(works.map { if (it.id == id) f(it) else it })

    fun updateWorker(workId: String, workerId: String, f: (Worker) -> Worker) =
        updateWork(workId) { w -> w.copy(workers = w.workers.map { if (it.id == workerId) f(it) else it }) }

    /** old = null adds a role; otherwise replaces it and renames it on every worker. */
    fun saveRole(old: String?, r: Role) {
        roles = if (old == null) roles + r else roles.map { if (it.name == old) r else it }
        if (old != null && old != r.name) works = works.map { w ->
            w.copy(workers = w.workers.map { if (it.role == old) it.copy(role = r.name) else it })
        }
        save()
    }

    private fun load(text: String) {
        val o = JSONObject(text)
        roles = o.getJSONArray("roles").objs().map { Role(it.getString("name"), it.getDouble("wage")) }
        works = o.getJSONArray("works").objs().map { w ->
            Work(w.getString("id"), w.getString("name"), w.getJSONArray("workers").objs().map { k ->
                val m = k.getJSONObject("marks")
                Worker(k.getString("id"), k.getString("name"), k.getString("role"),
                    m.keys().asSequence().associateWith { m.getString(it) })
            })
        }
    }

    private fun save() {
        val o = JSONObject()
            .put("roles", JSONArray(roles.map { JSONObject().put("name", it.name).put("wage", it.wage) }))
            .put("works", JSONArray(works.map { w ->
                JSONObject().put("id", w.id).put("name", w.name).put("workers", JSONArray(w.workers.map { k ->
                    JSONObject().put("id", k.id).put("name", k.name).put("role", k.role).put("marks", JSONObject(k.marks))
                }))
            }))
        val tmp = File(file.path + ".tmp")
        tmp.writeText(o.toString())
        if (file.exists()) file.copyTo(bak, overwrite = true) // previous good copy
        tmp.renameTo(file) // atomic: a crash mid-write never corrupts data.json
    }
}

private fun JSONArray.objs() = (0 until length()).map { getJSONObject(it) }
