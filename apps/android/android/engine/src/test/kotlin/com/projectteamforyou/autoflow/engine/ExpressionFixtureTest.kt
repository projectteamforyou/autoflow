package com.projectteamforyou.autoflow.engine

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.time.ZoneOffset

/**
 * Expression conformance: replays packages/core/fixtures/engine/expressions.json (produced by the TypeScript
 * evaluator, scripts/emit-expressions.mjs) and requires the exact value or the exact error message for every case.
 * A semantic change in the TypeScript engine shows up as a fixture diff, which this evaluator then has to follow.
 */
class ExpressionFixtureTest {
    private val file: File by lazy {
        System.getProperty("autoflow.fixtures")?.let { File(it, "engine/expressions.json") }?.takeIf { it.isFile }
            ?: javaClass.classLoader.getResource("fixtures/engine/expressions.json")?.let { File(it.toURI()) }
            ?: error("packages/core/fixtures/engine/expressions.json not found — run `pnpm --filter @autoflow/core build` first")
    }

    /** A fixture variable: plain JSON, or `{"$repeat": [text, count]}` for a long string (kept small in the file). */
    private fun expand(e: JsonElement): Value = when {
        e is JsonObject && e.containsKey("\$repeat") -> {
            val r = e["\$repeat"]!!.jsonArray
            Value.Str(r[0].jsonPrimitive.content.repeat(r[1].jsonPrimitive.longOrNull!!.toInt()))
        }
        e is JsonArray -> Value.VList(e.map { expand(it) })
        else -> Value.fromJson(e)
    }

    @Test fun everyFixtureCaseMatchesTheTypeScriptEvaluator() {
        val fx = Json.parseToJsonElement(file.readText()).jsonObject
        val vars = fx["vars"]!!.jsonObject.mapValues { expand(it.value) }.toMutableMap()
        val cases = fx["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue("expected expression cases", cases.size > 40)
        assertTrue(cases.any { "matches(" in it["expr"]!!.jsonPrimitive.content })
        // Same clock and RNG as packages/core/test/expressions-fixture.test.ts (Date.UTC(2026, 0, 1), 0.5).
        val env = ExprEnv(vars, now = { 1_767_225_600_000L }, random = { 0.5 }, zone = ZoneOffset.UTC)
        val failures = ArrayList<String>()
        for (c in cases) {
            val expr = c["expr"]!!.jsonPrimitive.content
            val expect = c["expect"]!!.jsonObject
            val wantError = (expect["error"] as? JsonPrimitive)?.content
            val got = try {
                evalExpr(expr, env)
            } catch (e: ExprError) {
                if (wantError == null) failures.add("$expr: expected ${expect["value"]}, threw \"${e.message}\"")
                else if (e.message != wantError) failures.add("$expr: expected error \"$wantError\", got \"${e.message}\"")
                continue
            }
            if (wantError != null) failures.add("$expr: expected error \"$wantError\", got $got")
            else {
                val want = Value.fromJson(expect["value"])
                if (want != got) failures.add("$expr: expected $want, got $got")
            }
        }
        if (failures.isNotEmpty()) fail("${failures.size} of ${cases.size} cases differ:\n" + failures.joinToString("\n"))
    }

    /** fixtures/engine/functions.json: json(), extract(), windowActive() and windowOpen() with odd input. */
    @Test fun everyFunctionCaseMatchesTheTypeScriptEvaluator() {
        val fx = Json.parseToJsonElement(File(file.parentFile, "functions.json").readText()).jsonObject
        // A text, {"$repeat": [text, count]}, or a list of those, joined.
        fun text(e: JsonElement?): String = when (e) {
            is JsonArray -> e.joinToString("") { text(it) }
            is JsonObject -> e["\$repeat"]!!.jsonArray.let { it[0].jsonPrimitive.content.repeat(it[1].jsonPrimitive.longOrNull!!.toInt()) }
            is JsonPrimitive -> e.content
            null -> ""
        }
        fun depth(v: Value): Int = if (v is Value.VList) 1 + (v.items.maxOfOrNull { depth(it) } ?: 0) else 0
        val windows = fx["windows"]!!.jsonObject.mapValues { (_, l) -> l.jsonArray.map { it.jsonPrimitive.content } }
        val cases = fx["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue(cases.size > 150)
        val failures = ArrayList<String>()
        for (c in cases) {
            val vars = mutableMapOf<String, Value>("t" to Value.Str(text(c["t"])), "p" to Value.Str(text(c["p"])), "big" to Value.Str(text(fx["big"])))
            val env = ExprEnv(vars, window = { q, active -> q in windows.getValue(if (active) "active" else "open") })
            val want = c["expect"]!!.jsonObject
            val got = try {
                val v = evalExpr(c["expr"]!!.jsonPrimitive.content, env)
                when {
                    "depth" in want -> depth(v) == text(want["depth"]).toInt()
                    "len" in want -> toStr(v).length == text(want["len"]).toInt()
                    else -> "error" !in want && v == Value.fromJson(want["value"])
                }
            } catch (e: ExprError) {
                e.message == (want["error"] as? JsonPrimitive)?.content
            }
            if (!got) failures.add("${c.toString().take(200)}: want $want")
        }
        if (failures.isNotEmpty()) fail("${failures.size} of ${cases.size} cases differ:\n" + failures.joinToString("\n"))
        // Without a run there is nobody to ask, and checking an expression asks nobody.
        assertEquals("windowOpen() only works while a flow runs", assertThrows(ExprError::class.java) { evalExpr("windowOpen(\"a\")", ExprEnv(HashMap())) }.message)
        assertEquals(null, checkExpr("windowOpen(\"a\") && windowActive(\"b\")"))
    }
}
