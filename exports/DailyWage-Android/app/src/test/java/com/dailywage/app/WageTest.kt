package com.dailywage.app

import org.junit.Assert.assertEquals
import org.junit.Test

class WageTest {
    @Test fun wageCountsPresentHalfAndAbsent() {
        val roles = listOf(Role("Labour", 500.0))
        val w = Worker("1", "Satpal", "Labour", mapOf(
            "2026-11-01" to PRESENT, "2026-11-02" to HALF, "2026-11-03" to ABSENT, "2026-12-01" to PRESENT,
        ))
        assertEquals(1.5, w.days("2026-11"), 0.0)
        assertEquals(750.0, w.wage(roles, "2026-11"), 0.0)
        assertEquals(1250.0, w.wage(roles), 0.0)
        assertEquals(0.0, w.copy(role = "Gone").wage(roles), 0.0)
        assertEquals(null, w.mark("2026-11-01", null).marks["2026-11-01"])
    }
}
