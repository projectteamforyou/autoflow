package com.projectteamforyou.autoflow.engine

/**
 * `json()` of the expression language: one value out of a JSON text — a port of packages/core/src/json.ts.
 *
 * An object is no value of the language and is given back as the exact piece of text it stands in, which a parsed object
 * no longer knows. So the text is checked once from front to back, noting where each value ends, and then the path is
 * followed. Nothing here calls itself on nested input, except for lists in lists, which the language limits anyway.
 *
 * As `JSON.parse` in JavaScript: of two members with one name the later one counts, `1e400` is infinite (and refused only
 * when it is the value asked for). A byte order mark in front is skipped, and half a surrogate pair becomes U+FFFD.
 */
internal class JsonText private constructor(private val s: String) {
    /** `ends[i]` is just past the value or name that starts at `i`. */
    private val ends = IntArray(s.length)
    private val root = scan()

    companion object {
        /** Deepest nesting of the text. */
        private const val MAX_JSON_DEPTH = 512
        private const val NOT_PATH = "json() path is not valid"

        /** The value at [path] in [text]; [Value.Null] when it is not there. */
        fun at(text: String, path: String): Value {
            val steps = parsePath(path)
            val doc = JsonText(text)
            var at = doc.root
            for (step in steps) at = doc.child(at, step) ?: return Value.Null
            return doc.value(at, 0, IntArray(1))
        }

        /** `data.items[0].name` as names (String) and numbers (Double, negative: from the end); `["my.name"]` for a name with dots or brackets. */
        private fun parsePath(path: String): List<Any> {
            val out = ArrayList<Any>()
            var i = 0
            while (i < path.length) {
                if (path[i] == '[') {
                    val q = path.getOrNull(i + 1)
                    if (q == '"' || q == '\'') {
                        val end = path.indexOf("$q]", i + 2)
                        if (end < 0) throw ExprError(NOT_PATH)
                        out.add(path.substring(i + 2, end))
                        i = end + 2
                        continue
                    }
                    val end = path.indexOf(']', i)
                    val digits = if (end < 0) "" else path.substring(i + 1, end)
                    val bare = digits.removePrefix("-")
                    if (bare.isEmpty() || bare.any { it !in '0'..'9' }) throw ExprError(NOT_PATH)
                    out.add(digits.toDouble())
                    i = end + 1
                    continue
                }
                // A dot between two names, none in front of the first.
                if ((i > 0) != (path[i] == '.')) throw ExprError(NOT_PATH)
                if (i > 0) i++
                var end = i
                while (end < path.length && path[end] != '.' && path[end] != '[' && path[end] != ']') end++
                if (end == i || path.getOrNull(end) == ']') throw ExprError(NOT_PATH)
                out.add(path.substring(i, end))
                i = end
            }
            return out
        }
    }

    private fun bad(): Nothing = throw ExprError("json() was given a text that is not valid JSON")

    /** The character at [i]; past the end NUL, which is no part of JSON. */
    private fun c(i: Int): Char = if (i < s.length) s[i] else '\u0000'

    private fun isDigit(i: Int) = c(i) in '0'..'9'

    private fun skipSpace(from: Int): Int {
        var i = from
        while (c(i) == ' ' || c(i) == '\n' || c(i) == '\r' || c(i) == '\t') i++
        return i
    }

    /** Just past the string that starts at [start]. */
    private fun stringEnd(start: Int): Int {
        if (c(start) != '"') bad()
        var i = start
        while (true) {
            val ch = c(++i)
            if (ch == '"') return i + 1
            if (ch < ' ') bad()
            if (ch != '\\') continue
            when (c(++i)) {
                'u' -> {
                    for (k in 1..4) if (c(i + k) !in '0'..'9' && c(i + k) !in 'a'..'f' && c(i + k) !in 'A'..'F') bad()
                    i += 4
                }
                '"', '\\', '/', 'b', 'f', 'n', 'r', 't' -> Unit
                else -> bad()
            }
        }
    }

    /** Just past the number, `true`, `false` or `null` that starts at [start]. */
    private fun plainEnd(start: Int): Int {
        for (word in arrayOf("true", "false", "null")) if (s.startsWith(word, start)) return start + word.length
        fun digits(from: Int): Int {
            var i = from
            while (isDigit(i)) i++
            return i
        }
        val first = if (c(start) == '-') start + 1 else start
        var i = if (c(first) == '0') first + 1 else digits(first)
        if (i == first) bad()
        // "1." and "1e" end before the dot or the e, where neither may stand.
        if (c(i) == '.' && isDigit(i + 1)) i = digits(i + 1)
        if (c(i) == 'e' || c(i) == 'E') {
            val from = if (c(i + 1) == '+' || c(i + 1) == '-') i + 2 else i + 1
            if (isDigit(from)) i = digits(from)
        }
        return i
    }

    /** A name and its colon; returns where the value starts. */
    private fun name(at: Int): Int {
        val end = stringEnd(at)
        ends[at] = end
        val i = skipSpace(end)
        if (c(i) != ':') bad()
        return skipSpace(i + 1)
    }

    /** Checks the whole text; returns where the value starts. */
    private fun scan(): Int {
        // Lists and objects that are not closed yet, by where they start.
        val open = IntArray(MAX_JSON_DEPTH)
        var depth = 0
        val root = skipSpace(if (c(0) == '\uFEFF') 1 else 0)
        var i = root
        while (true) {
            val start = i
            val ch = c(i)
            if (ch == '{' || ch == '[') {
                if (depth >= MAX_JSON_DEPTH) throw ExprError("json() text is nested too deeply")
                i = skipSpace(i + 1)
                if (c(i) != ch + 2) {
                    open[depth++] = start
                    if (ch == '{') i = name(i)
                    continue
                }
                i++
            } else i = if (ch == '"') stringEnd(i) else plainEnd(i)
            ends[start] = i
            // After a value: the next one, or the end of what it is in.
            while (true) {
                i = skipSpace(i)
                if (depth == 0) {
                    if (i < s.length) bad()
                    return root
                }
                val of = open[depth - 1]
                if (c(i) == ',') {
                    i = skipSpace(i + 1)
                    if (s[of] == '{') i = name(i)
                    break
                }
                if (c(i) != s[of] + 2) bad()
                ends[of] = ++i
                depth--
            }
        }
    }

    private fun text(i: Int): String {
        val raw = s.substring(i + 1, ends[i] - 1)
        if ('\\' !in raw) return wellFormed(raw)
        val out = StringBuilder(raw.length)
        var k = 0
        while (k < raw.length) {
            if (raw[k] != '\\') {
                out.append(raw[k++])
                continue
            }
            when (val e = raw[k + 1]) {
                'b' -> out.append('\b')
                'f' -> out.append('\u000C')
                'n' -> out.append('\n')
                'r' -> out.append('\r')
                't' -> out.append('\t')
                'u' -> {
                    out.append(raw.substring(k + 2, k + 6).toInt(16).toChar())
                    k += 4
                }
                else -> out.append(e)
            }
            k += 2
        }
        return wellFormed(out.toString())
    }

    /** Where the values of a list or an object start, and (for an object) their names. */
    private inline fun each(of: Int, visit: (value: Int, name: Int) -> Unit) {
        val end = ends[of] - 1
        var i = skipSpace(of + 1)
        while (i < end) {
            val value = if (s[of] == '{') skipSpace(skipSpace(ends[i]) + 1) else i
            visit(value, i)
            i = skipSpace(ends[value]) // at the comma, or at the end
            if (i < end) i = skipSpace(i + 1)
        }
    }

    private fun child(of: Int, step: Any): Int? {
        var found: Int? = null
        if (step is String && s[of] == '{') {
            each(of) { v, name -> if (text(name) == step) found = v }
        } else if (step is Double && s[of] == '[') {
            var size = 0
            each(of) { _, _ -> size++ }
            val want = if (step < 0) size + step else step
            var k = 0
            each(of) { v, _ -> if (k++.toDouble() == want) found = v }
        }
        return found
    }

    private fun value(i: Int, depth: Int, nodes: IntArray): Value = when (s[i]) {
        '"' -> Value.Str(text(i))
        '{' -> Value.Str(s.substring(i, ends[i]))
        '[' -> {
            if (depth > MAX_LIST_DEPTH) throw ExprError("list too large")
            val out = ArrayList<Value>()
            each(i) { v, _ ->
                if (++nodes[0] > MAX_LIST) throw ExprError("list too large")
                out.add(value(v, depth + 1, nodes))
            }
            Value.VList(out)
        }
        't' -> Value.TRUE
        'f' -> Value.FALSE
        'n' -> Value.Null
        else -> {
            val n = s.substring(i, ends[i]).toDouble()
            if (!n.isFinite()) throw ExprError("number out of range")
            Value.Num(n)
        }
    }
}
