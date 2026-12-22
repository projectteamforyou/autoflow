package com.projectteamforyou.autoflow.run

import android.graphics.BitmapFactory
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.ErrorCategory
import com.projectteamforyou.autoflow.system.ScreenCapture
import java.io.File
import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Template-image search used by `findImage` and image targets — a port of crates/engine/src/imagematch.rs
 * so a template scores the same on Windows and Android.
 *
 * Two-level zero-mean normalised cross-correlation: a coarse pass over a downscaled copy picks candidates, which are
 * refined at full resolution. Scores are in [-1, 1] and compared with the step's `confidence`.
 */
object ImageMatch {
    /** Grayscale image with float luma per pixel (row-major). */
    class Gray(val w: Int, val h: Int, val px: FloatArray)

    /** Thrown by [findTemplate] when [stopped] reports the run was stopped mid-search. */
    class Stopped : RuntimeException("stopped")

    /** From a screen capture (RGBA bytes, top-down rows): 0.299 R + 0.587 G + 0.114 B. */
    fun fromCapture(c: ScreenCapture.Capture): Gray {
        val n = c.w * c.h
        val px = FloatArray(n)
        val b = c.rgba
        for (i in 0 until n) {
            val o = i * 4
            px[i] = 0.299f * (b[o].toInt() and 255) + 0.587f * (b[o + 1].toInt() and 255) + 0.114f * (b[o + 2].toInt() and 255)
        }
        return Gray(c.w, c.h, px)
    }

    /** Loads a PNG (or any bitmap Android decodes) as grayscale; alpha is ignored like `load_png`. */
    fun loadTemplate(file: File): Gray {
        if (!file.isFile) throw BackendException("template image ${file.path} not found", ErrorCategory.TARGET)
        val opts = BitmapFactory.Options().apply { inPreferredConfig = android.graphics.Bitmap.Config.ARGB_8888 }
        // Files copied in by hand are not size-checked like imports: a huge image must fail this step, not kill the app
        // (OutOfMemoryError is not an Exception, so nothing further up would catch it).
        try {
            return decodeTemplate(file, opts)
        } catch (_: OutOfMemoryError) {
            throw BackendException("template image ${file.name} is too large for this device", ErrorCategory.ACTION)
        }
    }

    private fun decodeTemplate(file: File, opts: BitmapFactory.Options): Gray {
        val bmp = BitmapFactory.decodeFile(file.path, opts) ?: throw BackendException("invalid PNG: ${file.name}", ErrorCategory.ACTION)
        val w = bmp.width
        val h = bmp.height
        if (w == 0 || h == 0) {
            bmp.recycle()
            throw BackendException("template image is empty", ErrorCategory.ACTION)
        }
        val argb = IntArray(w * h)
        bmp.getPixels(argb, 0, w, 0, 0, w, h)
        bmp.recycle()
        val px = FloatArray(w * h)
        for (i in argb.indices) {
            val c = argb[i]
            px[i] = 0.299f * ((c shr 16) and 255) + 0.587f * ((c shr 8) and 255) + 0.114f * (c and 255)
        }
        return Gray(w, h, px)
    }

    private fun downscale(g: Gray, s: Int): Gray {
        if (s <= 1) return g
        val w = g.w / s
        val h = g.h / s
        val px = FloatArray(w * h)
        val area = (s * s).toFloat()
        for (y in 0 until h) {
            for (x in 0 until w) {
                var acc = 0f
                for (dy in 0 until s) {
                    val row = (y * s + dy) * g.w
                    for (dx in 0 until s) acc += g.px[row + x * s + dx]
                }
                px[y * w + x] = acc / area
            }
        }
        return Gray(w, h, px)
    }

    /**
     * Template minus its mean, and the norm of that. Sums are Double: over a bright 200×120 template a Float sum of
     * squares is off by more than the whole contrast of pale lines on white, which were then never found.
     */
    private fun zeroMean(t: Gray): Pair<DoubleArray, Double> {
        var sum = 0.0
        for (v in t.px) sum += v
        val mean = sum / maxOf(1, t.px.size)
        val z = DoubleArray(t.px.size) { t.px[it] - mean }
        var sq = 0.0
        for (v in z) sq += v * v
        return z to sqrt(sq)
    }

    /** Zero-mean NCC of the template (pre-centred [tz], norm [tn]) at (x, y). */
    private fun nccAt(img: Gray, tw: Int, th: Int, tz: DoubleArray, tn: Double, x: Int, y: Int): Float {
        val n = (tw * th).toDouble()
        val px = img.px
        var sum = 0.0
        var sumSq = 0.0
        var cross = 0.0
        for (ty in 0 until th) {
            val row = (y + ty) * img.w + x
            val trow = ty * tw
            for (tx in 0 until tw) {
                val v = px[row + tx].toDouble()
                sum += v
                sumSq += v * v
                cross += v * tz[trow + tx]
            }
        }
        val variance = maxOf(sumSq - sum * sum / n, 0.0)
        if (variance < 1e-3 || tn < 1e-3) return 0f
        return (cross / (sqrt(variance) * tn)).toFloat()
    }

    /** Best match: top-left x, y and score. */
    class Match(val x: Int, val y: Int, val score: Float)

    /**
     * Best match of [tpl] inside [img], or null when the template is larger than the image. A full-screen search can
     * take a while, so [stopped] is checked once per row and [Stopped] is thrown as soon as it reports true.
     */
    fun findTemplate(img: Gray, tpl: Gray, stopped: () -> Boolean): Match? {
        if (tpl.w > img.w || tpl.h > img.h || tpl.w == 0 || tpl.h == 0) return null
        val s = (minOf(tpl.w, tpl.h) / 8).coerceIn(1, 4)
        val ci = downscale(img, s)
        val ct = downscale(tpl, s)
        val (cz, cn) = zeroMean(ct)
        val maxCy = maxOf(0, ci.h - ct.h)
        val maxCx = maxOf(0, ci.w - ct.w)
        val cols = maxCx + 1
        // Candidates of the coarse pass, packed as score bits over inverted position: sorted ascending, the best comes
        // last and equal scores keep their scan order. A busy screen has millions, too many for an object each.
        var candidates = LongArray(1024)
        var count = 0
        for (y in 0..maxCy) {
            if (stopped()) throw Stopped()
            for (x in 0..maxCx) {
                val score = nccAt(ci, ct.w, ct.h, cz, cn, x, y)
                if (score > 0.4f) {
                    if (count == candidates.size) candidates = candidates.copyOf(count * 2)
                    candidates[count++] = (score.toRawBits().toLong() shl 32) or (Int.MAX_VALUE - (y * cols + x)).toLong()
                }
            }
        }
        candidates.sort(0, count)
        val r = 2 * s
        // Refining covers two coarse cells around a candidate, so its direct neighbours add nothing: without this the
        // few places went to one look-alike and its neighbours, and an icon among similar ones was missed. Small
        // templates can afford more places; the work stays bounded for large ones.
        val side = 2L * r + 1
        val places = (60_000_000L / (tpl.w.toLong() * tpl.h * side * side)).coerceIn(8, 32).toInt()
        val px = IntArray(places)
        val py = IntArray(places)
        var picked = 0
        var i = count - 1
        while (i >= 0 && picked < places) {
            if (i and 0xFFFF == 0 && stopped()) throw Stopped()
            val pos = Int.MAX_VALUE - candidates[i--].toInt()
            val x = pos % cols
            val y = pos / cols
            if ((0 until picked).all { abs(px[it] - x) > 1 || abs(py[it] - y) > 1 }) {
                px[picked] = x
                py[picked++] = y
            }
        }
        val (z, n) = zeroMean(tpl)
        var best: Match? = null
        val maxY = img.h - tpl.h
        val maxX = img.w - tpl.w
        for (c in 0 until picked) {
            if (best != null && best.score > 0.9999f) break // an exact copy: nothing can beat it
            val fx = px[c] * s
            val fy = py[c] * s
            for (y in maxOf(0, fy - r)..minOf(fy + r, maxY)) {
                if (stopped()) throw Stopped()
                for (x in maxOf(0, fx - r)..minOf(fx + r, maxX)) {
                    val score = nccAt(img, tpl.w, tpl.h, z, n, x, y)
                    if (best == null || score > best.score) best = Match(x, y, score)
                }
            }
        }
        return best
    }
}
