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
        b.add("b", 5_000, 5_010)
        assertEquals(listOf(Triple("a", 0L, 10_000L), Triple("b", 10_001L, 10L)), b.taken())
        repeat(199) { b.add("t", it * 100L, it * 100L + 20) }
        assertFalse(b.full)
        b.add("t", 20_000, 20_020)
        assertTrue(b.full)
    }

    @Test
    fun `a long series becomes several gestures with short pauses, a double tap keeps its own`() {
        val b = TouchBurst<Int>()
        repeat(25) { b.add(it, it * 300L, it * 300L + 60) }
        val g = TouchBurst.gestures(b.take())
        assertEquals(listOf(10, 10, 5), g.map { it.size })
        assertEquals((0 until 25).toList(), g.flatten().map { it.path })
        assertEquals(listOf(0L, 140L, 280L), g[1].take(3).map { it.startMs })
        b.add(1, 0, 60)
        b.add(2, 180, 230)
        assertEquals(listOf(0L, 180L), TouchBurst.gestures(b.take()).single().map { it.startMs })
    }

    @Test
    fun `it waits for the next touch of the same rhythm`() {
        val b = TouchBurst<Int>()
        b.touched(0)
        b.add(1, 0, 60)
        assertEquals(TouchBurst.GAP_MS, b.gap)
        b.touched(460) // while the first was passed on
        assertEquals("400 ms and some more", 550L, b.gap)
        b.add(2, 5_000, 5_060)
        b.touched(9_000)
        assertEquals("an old rhythm is over", TouchBurst.GAP_MS, b.gap)
    }
}
