package com.projectteamforyou.autoflow.a11y

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TouchBurstTest {
    private fun TouchBurst<String>.taken() = take().map { Triple(it.path, it.startMs, it.durationMs) }

    @Test
    fun `a double tap keeps its own timing`() {
        val b = TouchBurst<String>()
        b.add("a", 1_000, 1_060)
        b.add("b", 1_180, 1_230)
        assertEquals(listOf(Triple("a", 0L, 60L), Triple("b", 180L, 50L)), b.taken())
        assertEquals(emptyList<Any>(), b.taken())
    }

    @Test
    fun `the next burst starts at zero again`() {
        val b = TouchBurst<String>()
        b.add("a", 1_000, 1_060)
        b.take()
        b.add("b", 9_000, 9_000)
        assertEquals(listOf(Triple("b", 0L, 1L)), b.taken())
    }

    @Test
    fun `strokes never overlap and a burst ends`() {
        val b = TouchBurst<String>()
        b.add("a", 0, 30_000)
        assertTrue(b.full)
        b.add("b", 5_000, 5_010)
        assertEquals(listOf(Triple("a", 0L, 10_000L), Triple("b", 10_001L, 10L)), b.taken())
        repeat(9) { b.add("t", it * 100L, it * 100L + 20) }
        assertFalse(b.full)
        b.add("t", 900, 920)
        assertTrue(b.full)
    }
}
