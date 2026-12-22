package com.projectteamforyou.autoflow.run

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The same drawings, places and expected results as the tests in crates/engine/src/imagematch.rs. */
class ImageMatchTest {
    /** Pseudo-random icon: [strokes] one-pixel lines of [fg] on [bg] (the generator of the Rust test, bit for bit). */
    private class Pen(var seed: Int) {
        fun next(n: Int): Int {
            seed = seed * 1_664_525 + 1_013_904_223
            return (seed ushr 8) % n
        }

        fun drawing(w: Int, h: Int, bg: Float, fg: Float, strokes: Int): ImageMatch.Gray {
            val px = FloatArray(w * h) { bg }
            repeat(strokes) {
                var x = next(w)
                var y = next(h)
                val dir = next(3)
                repeat(4 + next(h)) {
                    if (x < w && y < h) px[y * w + x] = fg
                    if (dir != 1) x++
                    if (dir != 0) y++
                }
            }
            return ImageMatch.Gray(w, h, px)
        }
    }

    private fun paste(img: ImageMatch.Gray, tpl: ImageMatch.Gray, x: Int, y: Int) {
        for (row in 0 until tpl.h) tpl.px.copyInto(img.px, (y + row) * img.w + x, row * tpl.w, (row + 1) * tpl.w)
    }

    @Test
    fun `finds pale lines on white`() {
        val pen = Pen(7)
        val img = pen.drawing(500, 300, 255f, 247f, 12)
        val tpl = pen.drawing(200, 120, 255f, 247f, 6)
        paste(img, tpl, 131, 77)
        val m = ImageMatch.findTemplate(img, tpl) { false }!!
        assertEquals(131 to 77, m.x to m.y)
        assertTrue("score ${m.score}", m.score in 0.99f..1.001f)
    }

    @Test
    fun `finds one icon among many similar ones`() {
        val missed = (0 until 20).filter { i ->
            val pen = Pen(i * 977 + 5)
            val img = pen.drawing(480, 320, 40f, 220f, 20)
            for (k in 0 until 40) paste(img, pen.drawing(32, 32, 40f, 220f, 8), (k % 10) * 47 + 3, (k / 10) * 60 + 5)
            val tpl = pen.drawing(32, 32, 40f, 220f, 8)
            paste(img, tpl, 222, 271)
            val m = ImageMatch.findTemplate(img, tpl) { false }
            m == null || m.x != 222 || m.y != 271
        }
        assertEquals(emptyList<Int>(), missed)
    }

    @Test
    fun `edges of the image and pictures without contrast`() {
        val pen = Pen(3)
        val img = pen.drawing(120, 90, 0f, 255f, 6)
        val tpl = pen.drawing(24, 24, 0f, 255f, 6)
        for ((x, y) in listOf(0 to 0, 96 to 0, 0 to 66, 96 to 66)) {
            val copy = ImageMatch.Gray(img.w, img.h, img.px.copyOf()).also { paste(it, tpl, x, y) }
            val m = ImageMatch.findTemplate(copy, tpl) { false }!!
            assertEquals(x to y, m.x to m.y)
        }
        assertNull(ImageMatch.findTemplate(tpl, img) { false })
        assertNull(ImageMatch.findTemplate(img, ImageMatch.Gray(16, 16, FloatArray(256) { 9f })) { false })
    }
}
