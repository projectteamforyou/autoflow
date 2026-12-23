package com.projectteamforyou.autoflow.engine

/**
 * Cells copied from a spreadsheet or read from a CSV file, as rows of cells: the `csv()` function of expressions.
 * Mirrors `packages/core/src/csv.ts`; the shared cases are in `fixtures/engine/expressions.json`.
 */
object Csv {
    /** Lines looked at to tell a comma from a semicolon. */
    private const val GUESS_LINES = 50

    private fun skipStart(t: String): Int = t.indexOfFirst { it != '\uFEFF' && it != '\r' && it != '\n' }.let { if (it < 0) t.length else it }

    /** What is between two cells (null: a line is one cell). See `guessSeparator` in csv.ts. */
    private fun guessSeparator(text: String): Char? {
        val t = text.substring(skipStart(text))
        if (t.takeWhile { it != '\n' && it != '\r' }.contains('\t')) return '\t'
        // The last quote of an odd number has no partner.
        var left = t.count { it == '"' } / 2 * 2
        var quoted = false
        var lines = 0
        var commas = 0
        var semicolons = 0
        for (c in t) {
            if (lines >= GUESS_LINES) break
            if (c == '"' && left > 0) {
                quoted = !quoted
                left--
            } else if (!quoted) {
                when (c) {
                    '\n', '\r' -> lines++
                    '\t' -> if (lines == 0) return '\t'
                    ',' -> commas++
                    ';' -> semicolons++
                }
            }
        }
        return if (semicolons > 0 && semicolons >= commas) ';' else if (commas > 0) ',' else null
    }

    /** Does the quote before [from] open a quoted cell? */
    private fun closes(t: String, from: Int, sep: Char?): Boolean {
        var i = from
        while (i < t.length) {
            if (t[i] != '"') {
                i++
            } else if (t.getOrNull(i + 1) == '"') {
                i += 2
            } else {
                var j = i + 1
                while (t.getOrNull(j) == ' ') j++
                val next = t.getOrNull(j) ?: return true
                return next == '\n' || next == '\r' || next == sep
            }
        }
        return false
    }

    /** Cells of the largest table (MAX_CELLS in csv.ts). */
    private const val MAX_CELLS = 2_000_000L

    /** Rows of cells, all of the same length; empty lines are left out. Null: too large to be filled up. */
    fun parse(t: String, sep: Char? = guessSeparator(t)): List<List<String>>? {
        val rows = ArrayList<ArrayList<String>>()
        var row = ArrayList<String>()
        val cell = StringBuilder()
        // Only space in the cell so far. Asked at every quote: copying a long cell each time took seconds.
        var blank = true
        var quoted = false
        fun put(c: Char) {
            cell.append(c)
            if (blank && jsTrim(c.toString()).isNotEmpty()) blank = false
        }
        fun endCell() {
            row.add(jsTrim(cell.toString()))
            cell.setLength(0)
            blank = true
        }
        fun endRow() {
            endCell()
            while (row.isNotEmpty() && row.last().isEmpty()) row.removeAt(row.size - 1)
            if (row.isNotEmpty()) rows.add(row)
            row = ArrayList()
        }
        var i = skipStart(t)
        while (i < t.length) {
            val c = t[i]
            if (quoted) {
                if (c != '"') {
                    put(c)
                } else if (t.getOrNull(i + 1) == '"') {
                    put('"')
                    i++
                } else {
                    quoted = false
                }
            } else if (c == '"' && blank && closes(t, i + 1, sep)) {
                cell.setLength(0)
                quoted = true
            } else if (c == sep) {
                endCell()
            } else if (c == '\n' || c == '\r') {
                endRow()
                if (c == '\r' && t.getOrNull(i + 1) == '\n') i++
            } else {
                put(c)
            }
            i++
        }
        endRow()
        val width = rows.maxOfOrNull { it.size } ?: 0
        if (rows.size.toLong() * width > MAX_CELLS) return null
        for (r in rows) while (r.size < width) r.add("")
        return rows
    }
}
