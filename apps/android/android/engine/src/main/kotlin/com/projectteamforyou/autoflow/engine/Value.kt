package com.projectteamforyou.autoflow.engine

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonUnquotedLiteral
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import java.math.BigDecimal
import java.math.MathContext
import java.math.RoundingMode

/**
 * Runtime value of the safe expression language — the Kotlin mirror of `Value` in packages/core/src/expr.ts:
 * number | string | boolean | null | Value[]. Numbers are IEEE doubles, exactly like JavaScript.
 */
sealed class Value {
    data class Num(val v: Double) : Value()
    data class Str(val v: String) : Value()
    data class Bool(val v: Boolean) : Value()
    object Null : Value() {
        override fun toString(): String = "Null"
    }
    data class VList(val items: List<Value>) : Value()

    companion object {
        val TRUE = Bool(true)
        val FALSE = Bool(false)
        fun of(b: Boolean): Value = if (b) TRUE else FALSE
        fun of(n: Number): Value = Num(n.toDouble())
        fun of(s: String): Value = Str(s)
        fun list(vararg items: Value): Value = VList(items.toList())

        /** Converts arbitrary JSON (flow variable initial values, run inputs) into a Value. Objects become their JSON text. */
        fun fromJson(e: JsonElement?): Value = when (e) {
            null, JsonNull -> Null
            is JsonArray -> VList(e.map { fromJson(it) })
            is JsonObject -> Str(e.toString())
            is JsonPrimitive -> when {
                e.isString -> Str(e.content)
                e.booleanOrNull != null -> of(e.booleanOrNull!!)
                e.doubleOrNull != null -> Num(e.doubleOrNull!!)
                else -> Str(e.content)
            }
        }
    }
}

/**
 * Node budget for [toJson]: a list can nest shared sub-lists, so the number of leaves is not bounded by any single
 * `size`. Every element visited spends one; exhausting it throws the same "list too large" the expression guard
 * throws, so the walk cannot recurse past that limit. (toStr and looseEq are bounded differently, see below.)
 */
private fun nodeBudget() = intArrayOf(MAX_LIST)

private fun spendNode(budget: IntArray) {
    if (--budget[0] < 0) throw ExprError("list too large")
}

/** JSON encoding identical to what `JSON.stringify` produces for the TypeScript engine's values. */
fun Value.toJson(): JsonElement = toJson(nodeBudget())

@OptIn(ExperimentalSerializationApi::class)
private fun Value.toJson(budget: IntArray): JsonElement = when (this) {
    is Value.Num -> if (v.isFinite()) {
        // Written like JavaScript (1e+21, 5e-324), not like Double.toString (1.0E21, 4.9E-324).
        JsonUnquotedLiteral(jsNumberToString(v))
    } else JsonNull // JSON.stringify(NaN / Infinity) === "null"
    is Value.Str -> JsonPrimitive(v)
    is Value.Bool -> JsonPrimitive(v)
    Value.Null -> JsonNull
    is Value.VList -> JsonArray(items.map { spendNode(budget); it.toJson(budget) })
}

/** JavaScript `!!v`, except that lists are truthy only when non-empty (expr.ts `truthy`). */
fun truthy(v: Value): Boolean = when (v) {
    is Value.VList -> v.items.isNotEmpty()
    is Value.Num -> v.v != 0.0 && !v.v.isNaN()
    is Value.Str -> v.v.isNotEmpty()
    is Value.Bool -> v.v
    Value.Null -> false
}

/** expr.ts `toStr`: null → "", lists joined with ",", numbers formatted like JavaScript's `String(n)`. */
fun toStr(v: Value): String = when (v) {
    Value.Null -> ""
    // Nested lists could otherwise stringify into hundreds of MB before any size guard runs (expr.ts `listToStr`).
    is Value.VList -> listToStr(v.items, intArrayOf(MAX_STRING))
    is Value.Num -> jsNumberToString(v.v)
    is Value.Str -> v.v
    is Value.Bool -> if (v.v) "true" else "false"
}

/**
 * expr.ts `listToStr`: builds the joined text against a character budget (UTF-16 units, `budget[0]` = what is left)
 * and throws "string too large" before the whole string exists. Every character and
 * separator is charged once, so all engines fail on the same input.
 */
private fun listToStr(list: List<Value>, budget: IntArray): String {
    val parts = ArrayList<String>(list.size)
    for ((i, x) in list.withIndex()) {
        val s = when (x) {
            is Value.VList -> listToStr(x.items, budget)
            Value.Null -> ""
            else -> toStr(x)
        }
        budget[0] -= (if (x is Value.VList) 0 else s.length) + (if (i > 0) 1 else 0)
        if (budget[0] < 0) throw ExprError("string too large")
        parts.add(s)
    }
    return parts.joinToString(",")
}

/** expr.ts `toNum`: throws [ExprError] for strings that are not numbers. */
fun toNum(v: Value): Double = when (v) {
    is Value.Num -> v.v
    is Value.Bool -> if (v.v) 1.0 else 0.0
    Value.Null -> 0.0
    is Value.VList -> v.items.size.toDouble()
    is Value.Str -> {
        val n = jsStringToNumber(v.v)
        if (n.isNaN()) throw ExprError("\"${v.v}\" is not a number")
        n
    }
}

/** JavaScript `Number(v)` (never throws, may be NaN) — used by loose equality and variable coercion. */
fun jsCoerceNumber(v: Value): Double = when (v) {
    is Value.Num -> v.v
    is Value.Bool -> if (v.v) 1.0 else 0.0
    Value.Null -> 0.0
    is Value.Str -> jsStringToNumber(v.v)
    is Value.VList -> jsStringToNumber(toStr(v))
}

/** expr.ts `eq` with a fresh step budget — for callers outside an expression evaluation. */
fun looseEq(a: Value, b: Value): Boolean = looseEq(a, b, Budget())

/**
 * expr.ts `eq`: element-wise for lists, numeric when either side is a number, strict otherwise. Every element
 * comparison is charged to the evaluator's step [budget]: lists can share sub-lists (`setVar v = [v, v]` doubles the
 * logical size each time), so the walk is exponential in nesting depth and must be bounded like everything else.
 */
fun looseEq(a: Value, b: Value, budget: Budget): Boolean {
    budget.spend()
    if (a is Value.VList && b is Value.VList) {
        return a.items.size == b.items.size && a.items.indices.all { looseEq(a.items[it], b.items[it], budget) }
    }
    if (a is Value.Num || b is Value.Num) {
        if (a == Value.Null || b == Value.Null) return strictEq(a, b)
        val x = jsCoerceNumber(a)
        val y = jsCoerceNumber(b)
        if (!x.isNaN() && !y.isNaN()) return x == y
    }
    return strictEq(a, b)
}

private fun strictEq(a: Value, b: Value): Boolean = when {
    a is Value.Num && b is Value.Num -> a.v == b.v // NaN !== NaN, like JS
    a is Value.VList || b is Value.VList -> a === b
    else -> a == b
}

private val JS_WS = setOf(
    '\u0009', '\u000A', '\u000B', '\u000C', '\u000D', ' ', ' ', ' ', ' ', ' ', ' ', ' ',
    ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', '　', '﻿',
)

fun isJsWhitespace(c: Char): Boolean = c in JS_WS

/** `String.prototype.trim`. */
fun jsTrim(s: String): String {
    var start = 0
    var end = s.length
    while (start < end && isJsWhitespace(s[start])) start++
    while (end > start && isJsWhitespace(s[end - 1])) end--
    return s.substring(start, end)
}

/** `[0-9]`, not `\d`: Android's regex (ICU) also matches `１２` and `٣٤`, which JavaScript does not read as numbers. */
private val DECIMAL = Regex("^[+-]?([0-9]+\\.?[0-9]*|\\.[0-9]+)([eE][+-]?[0-9]+)?$")

/** JavaScript `Number(string)`. */
fun jsStringToNumber(raw: String): Double {
    val s = jsTrim(raw)
    if (s.isEmpty()) return 0.0
    when (s) {
        "Infinity", "+Infinity" -> return Double.POSITIVE_INFINITY
        "-Infinity" -> return Double.NEGATIVE_INFINITY
    }
    if (s.length > 2 && s[0] == '0') {
        val radix = when (s[1]) {
            'x', 'X' -> 16
            'o', 'O' -> 8
            'b', 'B' -> 2
            else -> 0
        }
        if (radix != 0) {
            // Only ASCII digits: Number("0x-1") and Number("0x１") are NaN, but BigInteger accepts the sign and any
            // Unicode digit.
            val digits = s.substring(2)
            if (!digits.all { it.code < 128 && Character.digit(it, radix) >= 0 }) return Double.NaN
            return java.math.BigInteger(digits, radix).toDouble()
        }
    }
    if (!DECIMAL.matches(s)) return Double.NaN
    return s.toDouble()
}

/**
 * The shortest decimal that reads back as [d] (the closest one when several do). `Double.toString` only promises that
 * from JDK 19 on; before that — every Android runtime up to at least 14 — it can print one digit too many
 * (2.0E-3 as "0.0020" or 2.2250738585072014E-308's neighbours), and it always prints two for the smallest subnormals
 * ("4.9E-324" where JavaScript prints "5e-324").
 */
private fun shortestDecimal(d: Double): BigDecimal {
    val printed = BigDecimal(d.toString()).stripTrailingZeros()
    val subnormal = d < java.lang.Double.MIN_NORMAL
    // Up to 15 digits survive a round trip unchanged, so a print that short is already the shortest.
    if (printed.precision() <= 15 && !subnormal) return printed
    val exact = BigDecimal(d)
    for (digits in (if (subnormal) 1 else 15)..16) {
        // Rounding up as well: next to a power of two the gap below is half as wide, so only the farther neighbour may fit.
        for (mode in arrayOf(RoundingMode.HALF_EVEN, RoundingMode.UP)) {
            val r = exact.round(MathContext(digits, mode))
            // Through text: BigDecimal.toDouble() is not correctly rounded on every runtime.
            if (r.toString().toDouble() == d) return r.stripTrailingZeros()
        }
    }
    return exact.round(MathContext(17, RoundingMode.HALF_EVEN)).stripTrailingZeros()
}

/** JavaScript `Number.prototype.toString()` (ECMA-262 Number::toString, radix 10). */
fun jsNumberToString(d: Double): String {
    if (d.isNaN()) return "NaN"
    if (d == Double.POSITIVE_INFINITY) return "Infinity"
    if (d == Double.NEGATIVE_INFINITY) return "-Infinity"
    if (d == 0.0) return "0"
    if (d < 0) return "-" + jsNumberToString(-d)
    if (d == Math.floor(d) && d < 9.007199254740992E15) return d.toLong().toString()
    // Shortest round-trip digits, then JS layout rules.
    val bd = shortestDecimal(d)
    val digits = bd.unscaledValue().toString()
    val k = digits.length
    val n = k - bd.scale() // value = 0.digits × 10^n
    return when {
        n in k..21 -> digits + "0".repeat(n - k)
        n in 1..21 -> digits.substring(0, n) + "." + digits.substring(n)
        n in -5..0 -> "0." + "0".repeat(-n) + digits
        else -> {
            val e = n - 1
            val sign = if (e >= 0) "+" else "-"
            val mant = if (k == 1) digits else digits[0] + "." + digits.substring(1)
            "${mant}e$sign${Math.abs(e)}"
        }
    }
}
