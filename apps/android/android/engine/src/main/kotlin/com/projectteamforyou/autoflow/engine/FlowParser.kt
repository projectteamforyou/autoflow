package com.projectteamforyou.autoflow.engine

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

data class ValidationIssue(val path: String, val message: String)

class FlowParseException(val issues: List<ValidationIssue>) :
    IllegalArgumentException(issues.take(5).joinToString("; ") { "${it.path.ifEmpty { "flow" }}: ${it.message}" })

/**
 * Validates and decodes a Flow document with the same rules and defaults as the zod schema in
 * packages/core/src/schema.ts (`parseFlow`). Unknown keys are ignored, like zod's default object parsing.
 */
object FlowParser {
    val json = Json { ignoreUnknownKeys = true; isLenient = false }

    fun parse(text: String): Flow {
        // Checked on the raw text: the JSON reader itself recurses, and Android threads have small stacks.
        if (nestingExceeds(text, MAX_JSON_DEPTH)) throw FlowParseException(listOf(ValidationIssue("", "document is nested too deeply")))
        val element = try {
            json.parseToJsonElement(text)
        } catch (e: StackOverflowError) {
            throw FlowParseException(listOf(ValidationIssue("", "document is nested too deeply")))
        }
        return parse(element)
    }

    /** Bracket depth of JSON text (strings and escapes skipped), stopping as soon as it exceeds [max]. */
    fun nestingExceeds(text: String, max: Int): Boolean {
        var depth = 0
        var inString = false
        var i = 0
        while (i < text.length) {
            val c = text[i]
            if (inString) {
                if (c == '\\') i++ else if (c == '"') inString = false
            } else when (c) {
                '"' -> inString = true
                '[', '{' -> if (++depth > max) return true
                ']', '}' -> depth--
            }
            i++
        }
        return false
    }

    /** Raw JSON limits checked before decoding (hostile nesting must fail with an issue, not a StackOverflowError). */
    const val MAX_JSON_DEPTH = 128
    const val MAX_JSON_NODES = 500_000
    const val MAX_STEP_DEPTH = 32
    const val MAX_TOTAL_STEPS = 10_000

    /** Iterative size/depth check — `checkJsonBounds` in schema.ts. */
    fun checkJsonBounds(element: JsonElement): String? {
        val stack = ArrayDeque<Pair<JsonElement, Int>>()
        stack.addLast(element to 1)
        var nodes = 0
        while (stack.isNotEmpty()) {
            val (e, depth) = stack.removeLast()
            if (++nodes > MAX_JSON_NODES) return "document is too large"
            val children = when (e) {
                is JsonObject -> e.values
                is JsonArray -> e
                else -> continue
            }
            if (depth > MAX_JSON_DEPTH) return "document is nested too deeply"
            nodes += children.size
            for (c in children) if (c is JsonObject || c is JsonArray) stack.addLast(c to depth + 1)
        }
        return null
    }

    /** Nesting depth and total step count — `checkStepStructure` in schema.ts. */
    fun checkStepStructure(steps: List<Step>): String? {
        var total = 0
        val stack = ArrayDeque<Pair<List<Step>, Int>>()
        stack.addLast(steps to 1)
        while (stack.isNotEmpty()) {
            val (l, depth) = stack.removeLast()
            if (depth > MAX_STEP_DEPTH) return "steps are nested more than $MAX_STEP_DEPTH levels deep"
            total += l.size
            if (total > MAX_TOTAL_STEPS) return "a flow can have at most $MAX_TOTAL_STEPS steps"
            for (s in l) for (c in s.children()) stack.addLast(c to depth + 1)
        }
        return null
    }

    fun parse(element: JsonElement): Flow {
        val issues = ArrayList<ValidationIssue>()
        val obj = element as? JsonObject ?: throw FlowParseException(listOf(ValidationIssue("", "expected object")))
        checkJsonBounds(obj)?.let { throw FlowParseException(listOf(ValidationIssue("", it))) }
        val flow = Reader(obj, "", issues).flow()
        if (issues.isNotEmpty() || flow == null) throw FlowParseException(issues.ifEmpty { listOf(ValidationIssue("", "invalid flow")) })
        checkStepStructure(flow.steps)?.let { throw FlowParseException(listOf(ValidationIssue("steps", it))) }
        val dup = duplicateIds(flow.steps)
        if (dup.isNotEmpty()) throw FlowParseException(dup.map { ValidationIssue("steps", "duplicate step id \"$it\"") })
        val names = HashSet<String>()
        for (sc in flow.scenes.orEmpty()) {
            if (!names.add(sc.name)) throw FlowParseException(listOf(ValidationIssue("scenes", "duplicate scene name \"${sc.name}\"")))
        }
        return flow
    }

    /** Non-throwing variant mirroring `parseFlow` → `{ ok, flow } | { ok: false, issues }`. */
    fun tryParse(element: JsonElement): Result<Flow> = runCatching { parse(element) }

    fun duplicateIds(steps: List<Step>): List<String> {
        val seen = HashSet<String>()
        val dup = LinkedHashSet<String>()
        walkSteps(steps) { s, _, _ -> if (!seen.add(s.id)) dup.add(s.id) }
        return dup.toList()
    }
}

private val ID_RE = Regex("^[A-Za-z0-9_-]+$")
private val VAR_RE = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
private val COLOR_RE = Regex("^#[0-9a-fA-F]{6}$")
private val DATETIME_RE = Regex("^([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?Z$")

private val CARDINAL_DIRECTIONS = listOf("up", "down", "left", "right")
private val DIAGONAL_DIRECTIONS = listOf("upLeft", "upRight", "downLeft", "downRight")

/** A real UTC timestamp, like zod's `datetime()`: "2026-02-30T00:00:00Z" has the right shape but is no date. */
private fun isDatetime(s: String): Boolean {
    val date = DATETIME_RE.matchEntire(s)?.groupValues?.get(1) ?: return false
    return try {
        java.time.LocalDate.parse(date)
        true
    } catch (e: java.time.format.DateTimeParseException) {
        false
    }
}
private const val MS_MAX = 86_400_000L
/** Coordinates are bounded to ±1 000 000 (`coord` in schema.ts). */
private const val COORD = 1_000_000.0
/** schema.ts `OPEN_URL_SCHEME` / `HTTP_URL_SCHEME`: the only schemes the backends open or request. */
private val OPEN_URL_SCHEME = Regex("^(https?|mailto):", RegexOption.IGNORE_CASE)
private val HTTP_URL_SCHEME = Regex("^https?:", RegexOption.IGNORE_CASE)
private val URL_SCHEME = Regex("^[A-Za-z][A-Za-z0-9+.-]*:")
/** Schemes whose authority WHATWG parses as a host (every other scheme is opaque: `mailto:x` has no host to check). */
private val SPECIAL_SCHEMES = setOf("http", "https", "ws", "wss", "ftp", "file")

/**
 * Whether WHATWG `new URL(s)` would succeed, for the address shapes flows contain: a scheme is required, and a
 * special scheme other than `file:` needs a non-empty host (`https://` and `http:///` alone fail; `http:///x` does
 * not — WHATWG skips extra slashes — but `http://:80`, `http://user@/x` and whitespace in the host do). Exotic host
 * failures (bad percent-encoding, out-of-range IPv4 literals, > 65535 ports) are not reproduced.
 */
internal fun isWhatwgUrl(raw: String): Boolean {
    // `new URL()` drops control characters and blanks at both ends: a pasted "https://example.com " is an address.
    val s = raw.trim { it <= ' ' }
    val m = URL_SCHEME.find(s) ?: return false
    val scheme = m.value.dropLast(1).lowercase()
    if (scheme !in SPECIAL_SCHEMES || scheme == "file") return true
    var i = m.value.length
    while (i < s.length && (s[i] == '/' || s[i] == '\\')) i++
    val end = s.indexOfAny(charArrayOf('/', '\\', '?', '#'), i).let { if (it < 0) s.length else it }
    var authority = s.substring(i, end)
    authority = authority.substringAfterLast('@')
    val host = if (authority.startsWith("[")) authority.substringBefore(']', authority) else authority.substringBeforeLast(':')
    if (host.isEmpty()) return false
    if (host.any { it <= ' ' }) return false
    return true
}
private val HEADER_RE = Regex("^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$")
private val SCENE_RE = Regex("^[A-Za-z0-9_-]+$")
private val HASH_RE = Regex("^[0-9a-f]{16}$")
private val THUMB_RE = Regex("^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$")
/** Largest inline scene thumbnail (`MAX_SCENE_THUMB_CHARS` in schema.ts). */
const val MAX_SCENE_THUMB_CHARS = 24 * 1024

private class Reader(val o: JsonObject, val path: String, val issues: MutableList<ValidationIssue>) {
    fun p(key: String) = if (path.isEmpty()) key else "$path.$key"
    fun fail(key: String, msg: String) {
        issues.add(ValidationIssue(p(key), msg))
    }

    fun has(key: String) = o[key] != null && o[key] !is JsonNull

    fun child(key: String): Reader? {
        val e = o[key] ?: return null
        if (e !is JsonObject) {
            fail(key, "expected object")
            return null
        }
        return Reader(e, p(key), issues)
    }

    fun str(key: String, required: Boolean = true, min: Int = 0, max: Int = Int.MAX_VALUE, re: Regex? = null, reMsg: String = "invalid"): String? {
        val e = o[key]
        if (e == null || e is JsonNull) {
            if (required) fail(key, "Required")
            return null
        }
        if (e !is JsonPrimitive || !e.isString) {
            fail(key, "Expected string")
            return null
        }
        val s = e.content
        if (s.length < min) fail(key, "String must contain at least $min character(s)")
        if (s.length > max) fail(key, "String must contain at most $max character(s)")
        if (re != null && !re.matches(s)) fail(key, reMsg)
        return s
    }

    fun id(key: String, required: Boolean = true) = str(key, required, 1, 64, ID_RE, "id must be [A-Za-z0-9_-]")
    fun varName(key: String, required: Boolean = true) = str(key, required, 1, 48, VAR_RE, "invalid variable name")
    fun expr(key: String, required: Boolean = true) = str(key, required, 0, 2000)

    fun num(key: String, required: Boolean = true, min: Double = Double.NEGATIVE_INFINITY, max: Double = Double.POSITIVE_INFINITY, int: Boolean = false, positive: Boolean = false): Double? {
        val e = o[key]
        if (e == null || e is JsonNull) {
            if (required) fail(key, "Required")
            return null
        }
        val d = (e as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
        if (d == null || !d.isFinite()) {
            fail(key, "Expected number")
            return null
        }
        if (int && d != Math.floor(d)) fail(key, "Expected integer, received float")
        if (d < min) fail(key, "Number must be greater than or equal to ${jsNumberToString(min)}")
        if (d > max) fail(key, "Number must be less than or equal to ${jsNumberToString(max)}")
        if (positive && d <= 0) fail(key, "Number must be greater than 0")
        return d
    }

    fun long(key: String, default: Long?, min: Long = Long.MIN_VALUE, max: Long = Long.MAX_VALUE): Long? =
        num(key, required = default == null, min = min.toDouble(), max = max.toDouble(), int = true)?.toLong() ?: default

    fun int(key: String, default: Int?, min: Int = Int.MIN_VALUE, max: Int = Int.MAX_VALUE): Int? =
        num(key, required = default == null, min = min.toDouble(), max = max.toDouble(), int = true)?.toInt() ?: default

    fun ms(key: String, default: Long?) = long(key, default, 0, MS_MAX)

    fun bool(key: String, default: Boolean?): Boolean? {
        val e = o[key]
        if (e == null || e is JsonNull) {
            if (default == null) fail(key, "Required")
            return default
        }
        val b = (e as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
        if (b == null) fail(key, "Expected boolean")
        return b ?: default
    }

    fun enum(key: String, values: List<String>, default: String?): String? {
        val e = o[key]
        if (e == null || e is JsonNull) {
            if (default == null) fail(key, "Required")
            return default
        }
        val s = (e as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (s == null || s !in values) {
            fail(key, "Invalid enum value. Expected ${values.joinToString(" | ") { "'$it'" }}")
            return default
        }
        return s
    }

    fun literal(key: String, value: String): String? {
        val s = str(key) ?: return null
        if (s != value) fail(key, "Invalid literal value, expected \"$value\"")
        return s
    }

    fun array(key: String, max: Int = Int.MAX_VALUE, min: Int = 0, required: Boolean = false): JsonArray? {
        val e = o[key]
        if (e == null || e is JsonNull) {
            if (required) fail(key, "Required")
            return null
        }
        if (e !is JsonArray) {
            fail(key, "Expected array")
            return null
        }
        if (e.size > max) fail(key, "Array must contain at most $max element(s)")
        if (e.size < min) fail(key, "Array must contain at least $min element(s)")
        return e
    }

    fun stringList(key: String, max: Int, itemMax: Int, allowed: List<String>? = null): List<String>? {
        val a = array(key, max) ?: return null
        return a.mapIndexedNotNull { i, e ->
            val s = (e as? JsonPrimitive)?.takeIf { it.isString }?.content
            when {
                s == null -> { fail("$key.$i", "Expected string"); null }
                s.length > itemMax -> { fail("$key.$i", "String must contain at most $itemMax character(s)"); null }
                allowed != null && s !in allowed -> { fail("$key.$i", "Invalid enum value"); null }
                else -> s
            }
        }
    }

    /**
     * `z.string().url().max(2048).refine(...)` in schema.ts. zod's `.url()` is WHATWG `new URL()`, which accepts
     * `{{var}}`, braces and spaces in the path/query (`https://example.com/?q={{name}}` is a valid template), so
     * java.net.URI (RFC 2396, rejects all of those) cannot be used here. What is checked: a scheme, and for http(s) a
     * non-empty host after `//` — the two ways `new URL()` fails for the addresses flows contain. The `kind` picks
     * the schema's scheme refinement: openUrl allows http(s) and mailto, http only http(s).
     */
    fun url(key: String, kind: String): String? {
        val s = str(key, max = 2048) ?: return null
        if (!isWhatwgUrl(s)) fail(key, "Invalid url")
        when (kind) {
            "openUrl" -> if (!OPEN_URL_SCHEME.containsMatchIn(s)) fail(key, "only http(s) and mailto URLs can be opened")
            "http" -> if (!HTTP_URL_SCHEME.containsMatchIn(s)) fail(key, "only http(s) URLs can be requested")
        }
        return s
    }

    fun datetime(key: String, required: Boolean): String? {
        val v = str(key, required) ?: return null
        if (!isDatetime(v)) fail(key, "Invalid datetime")
        return v
    }

    /* -------------------------------------------------------------- shapes */

    /** schema.ts `rect`: four `coord`s, each bounded to ±1 000 000 so native executors never see absurd values. */
    fun rect(key: String, required: Boolean = true): Target.Rect? {
        val r = child(key) ?: run { if (required && !has(key)) fail(key, "Required"); return null }
        val x = r.num("x", min = -COORD, max = COORD); val y = r.num("y", min = -COORD, max = COORD)
        val w = r.num("w", min = -COORD, max = COORD); val h = r.num("h", min = -COORD, max = COORD)
        return if (x != null && y != null && w != null && h != null) Target.Rect(x, y, w, h) else null
    }

    fun hotkey(key: String, required: Boolean = true): Hotkey? {
        val r = child(key) ?: run { if (required && !has(key)) fail(key, "Required"); return null }
        val k = r.str("key", min = 1, max = 32) ?: return null
        return Hotkey(k, r.stringList("modifiers", 4, 10, MODIFIERS) ?: emptyList())
    }

    fun target(key: String, required: Boolean = true): Target? {
        val r = child(key) ?: run { if (required && !has(key)) fail(key, "Required"); return null }
        return r.targetBody()
    }

    /** `DisplayRef`: a string (1..128) or `{ index: 0..15 }`. */
    fun displayRef(key: String): DisplayRef? {
        val e = o[key] ?: return null
        if (e is JsonNull) return null
        if (e is JsonPrimitive && e.isString) {
            val s = str(key, min = 1, max = 128) ?: return null
            return DisplayRef.Name(s)
        }
        val r = child(key) ?: return null
        val i = r.int("index", null, 0, 15) ?: return null
        return DisplayRef.Index(i)
    }

    fun sceneName(key: String, required: Boolean = true) = str(key, required, 1, 48, SCENE_RE, "scene name must be [A-Za-z0-9_-]")

    fun color(key: String, required: Boolean = true) = str(key, required, re = COLOR_RE, reMsg = "color must be #RRGGBB")

    /** A probe position: must be a point target. */
    fun point(key: String): Target.Point? {
        val r = child(key) ?: run { if (!has(key)) fail(key, "Required"); return null }
        if (r.enum("kind", listOf("point"), null) == null) return null
        return r.targetBody() as? Target.Point
    }

    fun targetBody(): Target? {
        val spaces = listOf("screen", "window", "normalized", "display")
        return when (enum("kind", listOf("point", "current", "region", "element", "image", "calc", "near"), null)) {
            "point" -> {
                val x = num("x", min = -COORD, max = COORD); val y = num("y", min = -COORD, max = COORD)
                val space = enum("space", spaces, "screen")!!
                val monitor = int("monitor", -1, 0, 16)?.takeIf { it >= 0 }
                val display = displayRef("display")
                if (x != null && y != null) Target.Point(x, y, space, monitor, display) else null
            }
            "current" -> Target.Current
            "region" -> {
                val x = num("x", min = -COORD, max = COORD); val y = num("y", min = -COORD, max = COORD)
                val w = num("w", positive = true, max = COORD); val h = num("h", positive = true, max = COORD)
                val space = enum("space", spaces, "screen")!!
                val pick = enum("pick", listOf("center", "random"), "center")!!
                val display = displayRef("display")
                if (x != null && y != null && w != null && h != null) Target.Region(x, y, w, h, space, pick, display) else null
            }
            "element" -> {
                val s = child("selector") ?: run { fail("selector", "Required"); return null }
                Target.Element(
                    Target.ElementSelector(
                        app = s.str("app", false, max = 260), window = s.str("window", false, max = 260), name = s.str("name", false, max = 260),
                        role = s.str("role", false, max = 64), automationId = s.str("automationId", false, max = 260),
                        text = s.str("text", false, max = 260), index = s.int("index", -1, 0, 999)?.takeIf { it >= 0 },
                    ),
                )
            }
            "image" -> imageBody()
            "calc" -> {
                val x = expr("x"); val y = expr("y")
                val space = enum("space", spaces - "window", "screen")!!
                val display = displayRef("display")
                if (x != null && y != null) Target.Calc(x, y, space, display) else null
            }
            "near" -> {
                val image = imageBody()
                val dx = int("dx", null, -5000, 5000); val dy = int("dy", null, -5000, 5000)
                if (image != null && dx != null && dy != null) Target.Near(image, dx, dy) else null
            }
            else -> null
        }
    }

    fun imageBody(): Target.Image? {
        val ref = str("ref", max = 200) ?: return null
        val conf = num("confidence", required = false, min = 0.5, max = 1.0) ?: 0.9
        val region = if (has("region")) rect("region") else null
        return Target.Image(ref, conf, region, displayRef("display"))
    }

    fun onError(): OnError? {
        val r = child("onError") ?: return null
        val strategy = r.enum("strategy", listOf("stop", "continue", "retry", "goto"), "stop")!!
        val gotoStepId = r.id("gotoStepId", required = false)
        // Without a target the executor silently fell back to "stop"; the lint rule only warned (schema.ts refine).
        if (strategy == "goto" && gotoStepId.isNullOrEmpty()) r.fail("gotoStepId", "gotoStepId is required for strategy \"goto\"")
        return OnError(
            strategy = strategy,
            retries = r.int("retries", 0, 0, 10)!!,
            backoffMs = r.ms("backoffMs", 500)!!,
            gotoStepId = gotoStepId,
            backoff = if (r.has("backoff")) r.enum("backoff", listOf("fixed", "linear", "exponential"), null) else null,
            maxBackoffMs = if (r.has("maxBackoffMs")) r.ms("maxBackoffMs", null) else null,
            jitter = if (r.has("jitter")) r.num("jitter", min = 0.0, max = 1.0) else null,
        )
    }

    fun steps(key: String, required: Boolean): List<Step>? {
        val a = array(key, max = 2000, required = required) ?: return if (required) null else emptyList()
        return a.mapIndexedNotNull { i, e ->
            if (e !is JsonObject) {
                fail("$key.$i", "Expected object")
                null
            } else {
                Reader(e, p("$key.$i"), issues).step()
            }
        }
    }

    fun step(): Step? {
        val type = str("type") ?: return null
        if (type !in STEP_TYPES) {
            fail("type", "Invalid discriminator value. Expected ${STEP_TYPES.joinToString(" | ") { "'$it'" }}")
            return null
        }
        val stepId = id("id") ?: return null
        val meta = StepMeta(
            id = stepId,
            label = str("label", false, max = 120),
            disabled = bool("disabled", false)!!,
            breakpoint = bool("breakpoint", false)!!,
            onError = onError(),
            stepTimeoutMs = if (has("stepTimeoutMs")) long("stepTimeoutMs", null, 1, MS_MAX) else null,
        )
        return when (type) {
            "click" -> Step.Click(
                meta, target("target") ?: return null, enum("button", BUTTONS, "left")!!, int("clicks", 1, 1, 3)!!,
                ms("holdMs", 0)!!, stringList("modifiers", 4, 10, MODIFIERS) ?: emptyList(),
            )
            "move" -> Step.Move(meta, target("target") ?: return null, ms("durationMs", 0)!!)
            "drag" -> {
                val from = target("from"); val to = target("to")
                if (from == null || to == null) return null
                Step.Drag(meta, from, to, ms("durationMs", 300)!!, enum("button", BUTTONS, "left")!!)
            }
            "scroll" -> Step.Scroll(meta, int("dx", 0, -10000, 10000)!!, int("dy", 0, -10000, 10000)!!, if (has("target")) target("target") else null)
            "key" -> Step.Key(
                meta, str("key", min = 1, max = 32) ?: return null, stringList("modifiers", 4, 10, MODIFIERS) ?: emptyList(),
                enum("action", listOf("press", "down", "up"), "press")!!, int("repeat", 1, 1, 1000)!!,
            )
            "type" -> Step.Type(meta, str("text", max = 10000) ?: return null, ms("perCharDelayMs", 0)!!)
            "wait" -> Step.Wait(meta, ms("ms", null) ?: return null, ms("jitterMs", 0)!!)
            "waitFor" -> Step.WaitFor(meta, condition() ?: return null, long("pollMs", 250, 50, 60_000)!!, ms("timeoutMs", 10_000)!!)
            "setVar" -> Step.SetVar(meta, varName("name") ?: return null, expr("value") ?: return null)
            "log" -> Step.Log(meta, str("message", max = 2000) ?: return null, enum("level", listOf("info", "warn", "error"), "info")!!)
            "notify" -> Step.Notify(meta, str("title", max = 120) ?: return null, str("body", false, max = 1000) ?: "")
            "confirm" -> Step.Confirm(meta, str("message", max = 500) ?: return null, varName("resultVar", false))
            "clipboard" -> Step.Clipboard(meta, enum("op", listOf("set", "get"), null) ?: return null, str("value", false, max = 10000), varName("var", false))
            "launchApp" -> Step.LaunchApp(meta, str("app", min = 1, max = 260) ?: return null, stringList("args", 16, 260) ?: emptyList())
            "openUrl" -> Step.OpenUrl(meta, url("url", "openUrl") ?: return null)
            "window" -> {
                val op = enum("op", listOf("focus", "minimize", "maximize", "restore", "close", "move", "resize"), null) ?: return null
                val m = child("match") ?: run { fail("match", "Required"); return null }
                Step.Window(meta, op, m.str("title", false, max = 260), m.str("app", false, max = 260), if (has("rect")) rect("rect") else null)
            }
            "androidGlobal" -> Step.AndroidGlobal(
                meta, enum("action", listOf("back", "home", "recents", "notifications", "quickSettings", "lockScreen", "screenshot", "powerDialog"), null) ?: return null,
            )
            "http" -> {
                val headers = LinkedHashMap<String, String>()
                child("headers")?.let { h ->
                    if (h.o.size > 50) fail("headers", "at most 50 headers")
                    if (h.o.keys.any { !HEADER_RE.matches(it) }) fail("headers", "invalid header name")
                    h.o.keys.forEach { k -> h.str(k, max = 2000)?.let { headers[k] = it } }
                }
                Step.Http(
                    meta, enum("method", listOf("GET", "POST", "PUT", "PATCH", "DELETE"), "GET")!!, url("url", "http") ?: return null, headers,
                    str("body", false, max = 100_000), varName("resultVar", false),
                )
            }
            "file" -> Step.File(
                meta, enum("op", listOf("read", "write", "append", "copy", "move", "delete", "exists"), null) ?: return null,
                str("path", max = 1024) ?: return null, str("dest", false, max = 1024), str("content", false, max = 1_000_000), varName("resultVar", false),
            )
            "ocr" -> Step.Ocr(meta, rect("region") ?: return null, varName("resultVar") ?: return null, displayRef("display"))
            "pixelCheck" -> Step.PixelCheck(
                meta, point("at") ?: return null, if (has("color")) color("color") else null, int("tolerance", 24, 0, 255)!!,
                varName("resultVar") ?: return null,
            )
            "waitForPixel" -> Step.WaitForPixel(
                meta, point("at") ?: return null, color("color") ?: return null, int("tolerance", 24, 0, 255)!!, bool("not", false)!!,
                long("pollMs", 250, 50, 60_000)!!, if (has("timeoutMs")) ms("timeoutMs", null) else null,
            )
            "matchScene" -> {
                val scenes = array("scenes", max = 32)?.let { a ->
                    a.mapIndexedNotNull { i, e ->
                        val s = (e as? JsonPrimitive)?.takeIf { it.isString }?.content
                        if (s == null || s.isEmpty() || s.length > 48 || !SCENE_RE.matches(s)) {
                            fail("scenes.$i", "scene name must be [A-Za-z0-9_-]")
                            null
                        } else {
                            s
                        }
                    }
                }
                Step.MatchScene(
                    meta, scenes, num("minSimilarity", required = false, min = 0.0, max = 1.0) ?: 0.9, varName("resultVar") ?: return null,
                    varName("similarityVar", false),
                )
            }
            "findImage" -> {
                val t = child("target") ?: run { fail("target", "Required"); return null }
                if (t.enum("kind", listOf("image"), null) == null) return null
                Step.FindImage(meta, t.imageBody() ?: return null, varName("resultVar") ?: return null, ms("timeoutMs", 5000)!!)
            }
            "runFlow" -> Step.RunFlow(meta, id("flowId") ?: return null)
            "switchProfile" -> Step.SwitchProfile(meta, id("profileId") ?: return null)
            "stop" -> Step.Stop(meta, str("reason", false, max = 200))
            "break" -> Step.Break(meta)
            "continue" -> Step.Continue(meta)
            "if" -> Step.If(meta, condition() ?: return null, steps("then", false) ?: emptyList(), steps("else", false) ?: emptyList())
            "loop" -> {
                val mode = enum("mode", listOf("count", "while", "forever"), null) ?: return null
                val count = if (has("count")) long("count", null, 1, 10_000_000) else null
                val cond = if (has("condition")) condition() else null
                if (mode == "count" && count == null) fail("", "loop.count required for mode=count")
                if (mode == "while" && cond == null) fail("", "loop.condition required for mode=while")
                val cooldown = if (has("cooldownMs")) ms("cooldownMs", null) else null
                Step.Loop(meta, mode, count, cond, varName("indexVar", false), steps("body", false) ?: emptyList(), cooldown)
            }
            "forEach" -> Step.ForEach(meta, expr("list") ?: return null, varName("itemVar") ?: return null, steps("body", false) ?: emptyList())
            "try" -> Step.Try(meta, steps("body", false) ?: emptyList(), steps("catch", false) ?: emptyList(), varName("errorVar", false))
            "group" -> Step.Group(meta, str("name", max = 120) ?: return null, if (has("collapsed")) bool("collapsed", false) else null, steps("body", false) ?: emptyList())
            else -> null
        }
    }

    /** `{ expr = "true", scene?, pixel? }` — every present part must hold. */
    fun condition(): Condition? {
        val c = child("condition") ?: run { fail("condition", "Required"); return null }
        val expr = c.expr("expr", required = false) ?: "true"
        val scene = c.child("scene")?.let { s ->
            val name = s.sceneName("name") ?: return null
            SceneCondition(name, s.num("minSimilarity", required = false, min = 0.0, max = 1.0) ?: 0.9, s.bool("not", false)!!)
        }
        val pixel = c.child("pixel")?.let { px ->
            val at = px.point("at") ?: return null
            PixelCondition(at, px.color("color") ?: return null, px.int("tolerance", 24, 0, 255)!!, px.bool("not", false)!!)
        }
        return Condition(expr, scene, pixel)
    }

    fun stage(): Stage? {
        val r = child("stage") ?: return null
        val display = r.displayRef("display") ?: run { if (!r.has("display")) r.fail("display", "Required"); return null }
        return Stage(display, if (r.has("pauseOnTakeover")) r.bool("pauseOnTakeover", null) else null, if (r.has("takeoverPx")) r.int("takeoverPx", null, 4, 500) else null)
    }

    fun scenes(): List<Scene>? {
        val a = array("scenes", max = 32) ?: return null
        return a.mapIndexedNotNull { i, e ->
            val r = (e as? JsonObject)?.let { Reader(it, p("scenes.$i"), issues) } ?: run { fail("scenes.$i", "Expected object"); return@mapIndexedNotNull null }
            val name = r.sceneName("name")
            val reg = r.child("region") ?: run { r.fail("region", "Required"); return@mapIndexedNotNull null }
            val x = reg.num("x", min = 0.0, max = 1.0); val y = reg.num("y", min = 0.0, max = 1.0)
            val w = reg.num("w", min = 0.0, max = 1.0, positive = true); val h = reg.num("h", min = 0.0, max = 1.0, positive = true)
            if (x != null && y != null && w != null && h != null && (x + w > 1.000001 || y + h > 1.000001)) r.fail("region", "region must lie inside the display")
            val hash = r.str("hash", re = HASH_RE, reMsg = "hash must be 16 hex digits")
            val thumb = r.str("thumb", false, max = MAX_SCENE_THUMB_CHARS, re = THUMB_RE, reMsg = "thumb must be a base64 image data URL")
            if (name == null || x == null || y == null || w == null || h == null || hash == null) null
            else Scene(name, r.displayRef("display"), Target.Rect(x, y, w, h), hash, thumb)
        }
    }

    fun trigger(): Trigger {
        val r = child("trigger") ?: return Trigger.Manual
        return when (r.enum("type", listOf("manual", "hotkey", "schedule", "appEvent", "deviceEvent", "location", "notification", "gesture"), null)) {
            "hotkey" -> Trigger.HotkeyTrigger(r.hotkey("hotkey") ?: Hotkey("?"), r.enum("scope", listOf("global", "app"), "global")!!, r.str("app", false, max = 260))
            "schedule" -> Trigger.Schedule(
                r.str("cron", false, max = 120), r.long("everyMs", -1, 60_000)?.takeIf { it >= 0 },
                r.datetime("startAt", false), r.datetime("endAt", false),
            )
            "appEvent" -> Trigger.AppEvent(r.enum("event", listOf("launched", "closed", "focused"), null) ?: "launched", r.str("app", max = 260) ?: "")
            "deviceEvent" -> Trigger.DeviceEvent(r.enum("event", DEVICE_EVENTS, null) ?: "charging")
            "location" -> Trigger.Location(
                r.num("lat", min = -90.0, max = 90.0) ?: 0.0, r.num("lng", min = -180.0, max = 180.0) ?: 0.0,
                r.num("radiusM", min = 50.0, max = 50_000.0) ?: 50.0, r.enum("on", listOf("enter", "exit"), null) ?: "enter",
            )
            "notification" -> Trigger.Notification(r.str("app", max = 260) ?: "", r.str("contains", false, max = 200))
            // Mouse gestures are drawn on Windows; on Android the flow still runs from the app (manually).
            "gesture" -> {
                r.gesture()
                Trigger.Manual
            }
            else -> Trigger.Manual
        }
    }

    /** Checks a gesture trigger as strictly as the other engines, although Android never listens for one. */
    fun gesture() {
        enum("button", listOf("right", "middle", "x1", "x2"), "right")
        stringList("modifiers", 4, 8, listOf("ctrl", "alt", "shift", "meta"))
        enum("scope", listOf("global", "app"), "global")
        str("app", false, max = 260)
        val diagonals = bool("diagonals", false)
        val dirs = stringList("directions", 8, 16, CARDINAL_DIRECTIONS + DIAGONAL_DIRECTIONS)
        if (dirs.isNullOrEmpty()) return fail("directions", "at least one direction is required")
        if (dirs.zipWithNext().any { (a, b) -> a == b }) fail("directions", "gesture directions must not repeat in a row")
        if (diagonals != true && dirs.any { it in DIAGONAL_DIRECTIONS }) fail("directions", "diagonal directions need diagonals: true")
    }

    fun limits(): Limits {
        val r = child("limits") ?: return Limits()
        val d = Limits()
        return Limits(
            maxDurationMs = r.long("maxDurationMs", d.maxDurationMs, 1000, 7 * MS_MAX)!!,
            maxActions = r.long("maxActions", d.maxActions, 1, 100_000_000)!!,
            maxIterations = r.long("maxIterations", d.maxIterations, 1, 100_000_000)!!,
            countdownMs = r.long("countdownMs", d.countdownMs, 0, 60_000)!!,
            preventOverlap = r.bool("preventOverlap", d.preventOverlap)!!,
            cooldownMs = r.ms("cooldownMs", d.cooldownMs)!!,
            maxSteps = if (r.has("maxSteps")) r.long("maxSteps", null, 1, 1_000_000_000) else null,
        )
    }

    fun variables(): List<VariableDef> {
        val a = array("variables", max = 200) ?: return emptyList()
        return a.mapIndexedNotNull { i, e ->
            val r = (e as? JsonObject)?.let { Reader(it, p("variables.$i"), issues) } ?: run { fail("variables.$i", "Expected object"); return@mapIndexedNotNull null }
            val name = r.varName("name") ?: return@mapIndexedNotNull null
            val initial = r.o["initial"]?.takeIf { it !is JsonNull }?.let { e ->
                // schema.ts `VariableDef.initial`: string(≤10 000) | number | boolean | array(≤10 000) of string(≤10 000) | number.
                // Nested arrays, objects and booleans inside a list fail the zod union with "Invalid input".
                val okScalar = { x: JsonElement, allowBool: Boolean ->
                    x is JsonPrimitive && (if (x.isString) x.content.length <= 10_000 else x.doubleOrNull != null || (allowBool && x.booleanOrNull != null))
                }
                val ok = okScalar(e, true) || (e is JsonArray && e.size <= 10_000 && e.all { okScalar(it, false) })
                if (!ok) r.fail("initial", "Invalid input")
                Value.fromJson(e)
            }
            VariableDef(name, r.enum("type", listOf("string", "number", "boolean", "list"), "string")!!, initial, r.str("prompt", false, max = 200))
        }
    }

    fun flow(): Flow? {
        literal("schemaVersion", SCHEMA_VERSION)
        val flowId = id("id")
        val name = str("name", min = 1, max = 120)
        val steps = steps("steps", true)
        val createdAt = datetime("createdAt", true)
        val updatedAt = datetime("updatedAt", true)
        val hk = child("hotkeys")
        val hotkeys = if (hk == null) FlowHotkeys() else FlowHotkeys(
            start = if (hk.has("start")) hk.hotkey("start") else null,
            pause = if (hk.has("pause")) hk.hotkey("pause") else null,
            stop = if (hk.has("stop")) hk.hotkey("stop") ?: FlowHotkeys().stop else FlowHotkeys().stop,
        )
        val screen = child("screen")?.let { s ->
            val w = s.num("width", int = true, positive = true)
            val h = s.num("height", int = true, positive = true)
            val sc = s.num("scale", required = false, positive = true) ?: 1.0
            if (w != null && h != null) ScreenRef(w.toInt(), h.toInt(), sc) else null
        }
        val flow = Flow(
            id = flowId ?: "",
            name = name ?: "",
            description = str("description", false, max = 4000) ?: "",
            tags = stringList("tags", 20, 32) ?: emptyList(),
            icon = str("icon", false, max = 32) ?: "bolt",
            color = str("color", false, re = COLOR_RE) ?: "#7C5CFF",
            targets = (if (has("targets")) array("targets", min = 1)?.let { stringList("targets", 3, 10, Platform.entries.map { it.json }) } else null)
                ?: listOf("windows", "android", "web"),
            mode = enum("mode", listOf("easy", "pro"), "easy")!!,
            trigger = trigger(),
            hotkeys = hotkeys,
            limits = limits(),
            variables = variables(),
            steps = steps ?: emptyList(),
            stage = stage(),
            onMissingDisplay = if (has("onMissingDisplay")) enum("onMissingDisplay", listOf("fail", "primary", "ask"), null) else null,
            scenes = scenes(),
            humanize = child("humanize")?.let { h ->
                Humanize(
                    offsetPx = h.int("offsetPx", 0, 0, 50)!!,
                    delayMs = h.long("delayMs", 0, 0, 5000)!!,
                    seed = if (h.has("seed")) h.long("seed", null, 0, 4_294_967_295L) else null,
                )
            },
            screen = screen,
            favorite = bool("favorite", false)!!,
            folder = str("folder", false, max = 120),
            createdAt = createdAt ?: "",
            updatedAt = updatedAt ?: "",
            revision = long("revision", 0, 0)!!,
            source = o,
        )
        return if (flowId == null || name == null || steps == null || createdAt == null || updatedAt == null) null else flow
    }

    companion object {
        val BUTTONS = listOf("left", "right", "middle", "x1", "x2")
        val MODIFIERS = listOf("ctrl", "alt", "shift", "meta")
        val DEVICE_EVENTS = listOf(
            "charging", "batteryLow", "wifiConnected", "wifiDisconnected", "bluetoothConnected", "headsetPlugged", "bootCompleted",
            "deviceConnected", "deviceDisconnected",
        )
    }
}
