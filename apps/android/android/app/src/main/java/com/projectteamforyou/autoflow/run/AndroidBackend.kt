package com.projectteamforyou.autoflow.run

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.engine.Backend
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.ErrorCategory
import com.projectteamforyou.autoflow.engine.FlowRun
import com.projectteamforyou.autoflow.engine.InputAction
import com.projectteamforyou.autoflow.engine.Platform
import com.projectteamforyou.autoflow.engine.ScreenInfo
import com.projectteamforyou.autoflow.engine.Target
import com.projectteamforyou.autoflow.engine.Value
import com.projectteamforyou.autoflow.keyforge.ProfileManager
import com.projectteamforyou.autoflow.system.DeviceState
import com.projectteamforyou.autoflow.system.Notifications
import com.projectteamforyou.autoflow.system.ScreenCapture
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.random.Random

/**
 * Executes engine actions on Android. Input (tap, long press, swipe, scroll, typing, key mapping, system actions) goes
 * through [AutoFlowAccessibilityService]; screen reading (pixel and scene probes, image targets / findImage, OCR) goes
 * through [ScreenCapture] (MediaProjection, enabled by the user per app start) with ML Kit for text; everything else
 * uses ordinary platform APIs. Point targets: `normalized` scales by the real display size in the current rotation;
 * `screen` (and `window`, there are no desktop windows on Android) are physical pixels.
 *
 * Still unsupported on Android: mouse moves and the `current` pointer target (no pointer), desktop windows, and
 * location triggers (no location permission is declared).
 */
class AndroidBackend(private val context: Context) : Backend {
    /** Whether the run is paused; a target that shows up meanwhile is not tapped before it goes on. */
    @Volatile var paused: () -> Boolean = { false }

    override val platform = Platform.ANDROID

    override suspend fun screen(): ScreenInfo = DeviceState.screen(context)

    /** The service; just after the process started (a schedule woke it), Android may still be connecting it. */
    private suspend fun a11y(): AutoFlowAccessibilityService = connectedService()
        ?: throw BackendException(
            "AutoFlow's accessibility service is off. Turn it on in Settings › Accessibility › AutoFlow to run taps, swipes and typing.",
            ErrorCategory.PERMISSION,
        )

    private suspend fun connectedService(): AutoFlowAccessibilityService? {
        val until = System.nanoTime() + SERVICE_WAIT_NS
        while (AutoFlowAccessibilityService.instance == null && DeviceState.accessibilityEnabled(context) && System.nanoTime() < until) delay(50)
        return AutoFlowAccessibilityService.instance
    }

    /**
     * Waits up to 3 s for the text field the tap before this step opened: web pages and apps that are still opening
     * give it the focus late. Not longer: the step itself then says that there is none.
     */
    private suspend fun awaitTextField(svc: AutoFlowAccessibilityService) {
        val until = System.nanoTime() + 3_000_000_000L
        while (paused() || (svc.text.focusedEditable() == null && System.nanoTime() < until)) delay(100)
        // Another screen may have come to the front in the meantime.
        svc.guardProtectedScreen()
    }

    /** Physical pixel for a target. */
    private suspend fun point(t: Target, svc: AutoFlowAccessibilityService?): Pair<Float, Float> {
        val at = pointNow(t, svc)
        if (!paused() || (t !is Target.Element && t !is Target.Image)) return at
        while (paused()) delay(50)
        return point(t, null) // it may be elsewhere by now
    }

    private suspend fun pointNow(t: Target, svc: AutoFlowAccessibilityService?): Pair<Float, Float> {
        val s = DeviceState.screen(context)
        return when (t) {
            is Target.Point -> if (t.space == "normalized") {
                // 100 % is the last pixel, not beyond the edge.
                minOf(t.x * s.width, s.width - 1.0).toFloat() to minOf(t.y * s.height, s.height - 1.0).toFloat()
            } else t.x.toFloat() to t.y.toFloat()
            is Target.Region -> {
                val sw = if (t.space == "normalized") s.width.toDouble() else 1.0
                val sh = if (t.space == "normalized") s.height.toDouble() else 1.0
                val fx = if (t.pick == "random") Random.nextDouble() else 0.5
                val fy = if (t.pick == "random") Random.nextDouble() else 0.5
                ((t.x + t.w * fx) * sw).toFloat() to ((t.y + t.h * fy) * sh).toFloat()
            }
            is Target.Element -> {
                // Like an image, up to 3 s: the screen the tap before this one opened may still be on its way.
                val until = System.nanoTime() + 3_000_000_000L
                var r = (svc ?: a11y()).findElement(t.selector)
                while (r == null && (System.nanoTime() < until || paused())) {
                    delay(200)
                    r = a11y().findElement(t.selector)
                }
                r ?: throw BackendException("no on-screen element matches ${describe(t.selector)}", ErrorCategory.TARGET)
                r.exactCenterX() to r.exactCenterY()
            }
            is Target.Image -> {
                // Like Windows: up to 3 s for the template to show up, centre of the best match.
                val (ix, iy) = findImage(t.ref, t.confidence, FlowRun.IMAGE_WAIT_MS, t.region)
                    ?: throw BackendException("image \"${t.ref}\" not found on screen", ErrorCategory.TARGET)
                ix.toFloat() to iy.toFloat()
            }
            is Target.Calc, is Target.Near -> throw BackendException("unresolved target", ErrorCategory.INTERNAL) // the engine works these out
            Target.Current -> throw BackendException("Android has no pointer position; pick a point instead", ErrorCategory.UNSUPPORTED)
        }.also { (x, y) ->
            if (x < 0 || y < 0 || x > s.width || y > s.height) {
                throw BackendException("point ${x.roundToInt()},${y.roundToInt()} is outside the ${s.width}×${s.height} screen", ErrorCategory.TARGET)
            }
        }
    }

    private fun describe(sel: Target.ElementSelector) = listOfNotNull(
        sel.text?.let { "text \"$it\"" }, sel.name?.let { "name \"$it\"" }, sel.automationId?.let { "id \"$it\"" },
        sel.role?.let { "role $it" }, sel.app?.let { "in $it" },
    ).joinToString(", ").ifEmpty { "the selector" }

    override suspend fun perform(action: InputAction): Value? {
        when (action) {
            is InputAction.Click -> {
                val svc = a11y()
                svc.guardProtectedScreen()
                val (x, y) = point(action.target, svc)
                // Right click → long press (the Android context-menu gesture); other buttons tap.
                val hold = if (action.holdMs == 0L && action.button == "right") 600L else action.holdMs
                svc.tap(x, y, hold, action.clicks, paused)
            }
            is InputAction.Drag -> {
                val svc = a11y()
                svc.guardProtectedScreen()
                val (x1, y1) = point(action.from, svc)
                val (x2, y2) = point(action.to, svc)
                svc.swipe(x1, y1, x2, y2, action.durationMs, paused)
            }
            is InputAction.Scroll -> {
                val svc = a11y()
                svc.guardProtectedScreen()
                val s = DeviceState.screen(context)
                val (cx, cy) = action.target?.let { point(it, svc) } ?: ((s.width / 2f) to (s.height / 2f))
                // One wheel notch (120) ≈ a quarter screen. Positive dy scrolls content down → the finger moves up.
                fun dist(units: Int, size: Int) = (units / 120f * size * 0.25f).coerceIn(-size * 0.8f, size * 0.8f)
                val ddx = dist(action.dx, s.width)
                val ddy = dist(action.dy, s.height)
                if (abs(ddx) < 1 && abs(ddy) < 1) return null
                val x1 = (cx + ddx / 2).coerceIn(1f, s.width - 1f)
                val y1 = (cy + ddy / 2).coerceIn(1f, s.height - 1f)
                val x2 = (cx - ddx / 2).coerceIn(1f, s.width - 1f)
                val y2 = (cy - ddy / 2).coerceIn(1f, s.height - 1f)
                svc.swipe(x1, y1, x2, y2, 300, paused)
            }
            is InputAction.Move -> throw BackendException("Android has no mouse pointer to move", ErrorCategory.UNSUPPORTED)
            is InputAction.Key -> {
                val svc = a11y()
                svc.guardProtectedScreen()
                if (svc.keys.needsTextField(action.key, action.modifiers, action.action)) awaitTextField(svc)
                svc.keys.send(action.key, action.modifiers, action.action)
            }
            is InputAction.TypeText -> {
                val svc = a11y()
                svc.guardProtectedScreen()
                awaitTextField(svc)
                svc.text.type(action.text, action.perCharDelayMs)
            }
            is InputAction.AndroidGlobal -> {
                val svc = a11y()
                svc.guardProtectedScreen()
                svc.globalAction(action.action)
            }
            is InputAction.LaunchApp -> launchApp(action.app, action.args)
            is InputAction.OpenUrl -> openUrl(action.url)
            is InputAction.ClipboardSet -> withContext(Dispatchers.Main) {
                context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("AutoFlow", action.value))
            }
            InputAction.ClipboardGet -> return withContext(Dispatchers.Main) {
                val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
                    ?: throw BackendException(
                        "Android lets only the app in front (or the keyboard) read the clipboard; open AutoFlow first or use a clipboard set step",
                        ErrorCategory.ENVIRONMENT,
                    )
                Value.Str(if (clip.itemCount > 0) clip.getItemAt(0).coerceToText(context)?.toString() ?: "" else "")
            }
            is InputAction.Notify -> if (!Notifications.postFlowMessage(context, action.title, action.body)) {
                throw BackendException("notifications are turned off for AutoFlow", ErrorCategory.PERMISSION)
            }
            is InputAction.Http -> return http(action)
            is InputAction.FileOp -> return file(action)
            is InputAction.Ocr -> {
                val r = action.region
                val shot = ScreenCapture.capture(context, px(r.x), px(r.y), px(r.w), px(r.h))
                return Value.Str(TextRecognizers.recognize(context, shot.toBitmap()))
            }
            is InputAction.FindImage -> {
                val found = findImage(action.ref, action.confidence, action.timeoutMs, action.region) ?: return Value.Null
                return Value.list(Value.of(found.first), Value.of(found.second))
            }
            is InputAction.Pixel -> return Value.Str(ScreenCapture.pixelHex(context, px(action.x), px(action.y)))
            is InputAction.SceneHash -> {
                val r = action.region
                return Value.Str(ScreenCapture.sceneHash(context, px(r.x), px(r.y), px(r.w), px(r.h)))
            }
            is InputAction.SwitchProfile -> ProfileManager.activate(action.profileId)
            is InputAction.Window -> throw BackendException("Android has no desktop windows", ErrorCategory.UNSUPPORTED)
        }
        return null
    }

    /** The name of the app asked about last: it is asked for every 50 ms in a tight wait. */
    @Volatile private var label: Pair<String, String>? = null

    /**
     * windowActive(): the package or a part of the name of the app in front, ignoring case. Which other apps are open
     * Android tells nobody; such flows are stopped before they start, unless another flow calls them.
     */
    override fun windowIs(q: String, active: Boolean): Boolean {
        if (!active) throw BackendException("windowOpen() works only on Windows; Android does not tell which apps are open", ErrorCategory.UNSUPPORTED)
        // Not on the main thread (RunManager), so waiting for the service that is just being connected blocks nothing.
        val svc = AutoFlowAccessibilityService.instance ?: runBlocking { a11y() }
        val pkg = svc.frontApp() ?: return false
        if (pkg.equals(q, ignoreCase = true)) return true
        val name = label?.takeIf { it.first == pkg }?.second ?: DeviceState.appLabel(context, pkg).also { label = pkg to it }
        return name.contains(q, ignoreCase = true)
    }

    override suspend fun confirm(message: String): Boolean = ConfirmBroker.ask(context, message)

    /* ---------------------------------------------------------------- screen */

    /** Engine coordinates (f64) to physical pixels, rounded like the Windows backend. */
    private fun px(v: Double): Int = v.roundToInt()

    /**
     * Template images live in AutoFlow's own folder next to flow files: `AutoFlow/images/<ref>.png`, the same
     * `<ref>.png` rule as the desktop's images folder (`safe_ref` in apps/desktop: letters, digits, `_ - .`).
     */
    private fun templateFile(ref: String): File {
        if (!TemplateImages.isValidRef(ref)) throw BackendException("invalid image reference \"$ref\"", ErrorCategory.VALIDATION)
        val f = File(TemplateImages.dir(context), "$ref.png")
        if (!f.isFile) {
            throw BackendException(
                "template image \"$ref\" is not on this phone (copy it to Android/data/${context.packageName}/files/AutoFlow/images/$ref.png)",
                ErrorCategory.TARGET,
            )
        }
        return f
    }

    /**
     * Searches the screen (or [region], physical px) for a template until [timeoutMs] passes — `find_on_screen` in
     * capture.rs. Returns the match centre in physical pixels, null when not found in time. The search itself runs
     * on a worker thread and is interrupted (per row) when the run is stopped.
     */
    private suspend fun findImage(ref: String, confidence: Double, timeoutMs: Long, region: Target.Rect?): Pair<Int, Int>? {
        val tpl = withContext(Dispatchers.IO) { ImageMatch.loadTemplate(templateFile(ref)) }
        val s = DeviceState.screen(context)
        val x = region?.let { px(it.x) } ?: 0
        val y = region?.let { px(it.y) } ?: 0
        val w = region?.let { px(it.w) } ?: s.width
        val h = region?.let { px(it.h) } ?: s.height
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            val shot = ScreenCapture.capture(context, x, y, w, h)
            val img = ImageMatch.fromCapture(shot)
            val m = try {
                runInterruptible(Dispatchers.Default) { ImageMatch.findTemplate(img, tpl) { Thread.currentThread().isInterrupted } }
            } catch (_: ImageMatch.Stopped) {
                throw CancellationException("stopped")
            }
            if (m != null && m.score.toDouble() >= confidence) {
                return (shot.x + m.x + tpl.w / 2) to (shot.y + m.y + tpl.h / 2)
            }
            if (System.currentTimeMillis() >= deadline) return null
            delay(250)
        }
    }

    /* --------------------------------------------------------------- intents */

    private suspend fun startActivity(intent: Intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // Starting from the accessibility service's context is exempt from background-activity-start limits.
        val service = connectedService()
        // Without it Android 10+ drops the start of an app in the background, and says nothing.
        if (service == null && android.os.Build.VERSION.SDK_INT >= 29 && !com.projectteamforyou.autoflow.MainActivity.onScreen) {
            throw BackendException(
                "Android lets AutoFlow open apps and links from the background only while its accessibility service is on. Turn it on in Settings › Accessibility › AutoFlow.",
                ErrorCategory.PERMISSION,
            )
        }
        val host: Context = service ?: context
        try {
            host.startActivity(intent)
        } catch (e: Exception) {
            throw BackendException("could not open: ${e.message ?: e.javaClass.simpleName}", ErrorCategory.ACTION)
        }
    }

    private suspend fun launchApp(pkg: String, args: List<String>) {
        connectedService()?.guardPackage(pkg)
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)
            ?: throw BackendException("app \"$pkg\" is not installed or has no launcher screen", ErrorCategory.TARGET)
        // Android apps take no argv: the first argument may be a URI to open with that app, the rest ride along as extras.
        args.firstOrNull()?.takeIf { it.contains("://") }?.let { intent.action = Intent.ACTION_VIEW; intent.data = Uri.parse(it) }
        if (args.isNotEmpty()) intent.putExtra("com.projectteamforyou.autoflow.ARGS", args.toTypedArray())
        startActivity(intent)
    }

    private suspend fun openUrl(url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme !in setOf("http", "https", "mailto", "tel", "geo", "market")) {
            throw BackendException("only http(s), mailto, tel, geo and market links can be opened", ErrorCategory.ACTION)
        }
        startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
    }

    /* ------------------------------------------------------------------ http */

    private suspend fun http(a: InputAction.Http): Value = runInterruptible(Dispatchers.IO) {
        val url = try {
            URL(a.url)
        } catch (e: java.net.MalformedURLException) {
            throw BackendException("invalid URL", ErrorCategory.VALIDATION)
        }
        // Only network requests: file:, jar: or content-like schemes must never reach app-private data.
        if (url.protocol != "http" && url.protocol != "https") {
            throw BackendException("only http and https URLs are allowed", ErrorCategory.VALIDATION)
        }
        val conn = url.openConnection() as? HttpURLConnection
            ?: throw BackendException("only http and https URLs are allowed", ErrorCategory.VALIDATION)
        try {
            conn.requestMethod = a.method
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            // Never followed, like the desktop engine: the step's URL was risk-checked (a local-network address needs
            // approval), the Location header was not, so a public URL could otherwise bounce the request into the LAN.
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("User-Agent", "AutoFlow-Android")
            a.headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
            if (a.body != null && a.method != "GET") {
                conn.doOutput = true
                conn.outputStream.use { it.write(a.body!!.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            if (code in 300..399) {
                val to = conn.getHeaderField("Location") ?: "?"
                throw BackendException("HTTP $code redirect to $to (redirects are not followed)", ErrorCategory.ACTION)
            }
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val text = stream?.use { decodeBody(readCapped(it), conn.contentType) } ?: ""
            if (code >= 400) throw BackendException("HTTP $code from ${URL(a.url).host}", ErrorCategory.ACTION)
            Value.Str(text)
        } catch (e: BackendException) {
            throw e
        } catch (e: java.io.IOException) {
            // A network problem (offline, DNS, timeout), as on the desktop: category environment.
            throw BackendException("request failed: ${e.message ?: e.javaClass.simpleName}", ErrorCategory.ENVIRONMENT)
        } finally {
            conn.disconnect()
        }
    }

    /** The whole answer, or an error: half a JSON file that counts as success is worse. Same limit as the desktop engine. */
    private fun readCapped(input: java.io.InputStream): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val n = input.read(buf)
            if (n < 0) return out.toByteArray()
            if (out.size() + n > MAX_HTTP_BYTES) throw BackendException("the response is larger than ${MAX_HTTP_BYTES / 1024 / 1024} MB", ErrorCategory.ACTION)
            out.write(buf, 0, n)
        }
    }

    /* ------------------------------------------------------------------ file */

    /** AutoFlow's own folder (Android/data/<app>/files/AutoFlow): flow files and template images. */
    private fun sandboxRoot(): File = File(context.getExternalFilesDir(null) ?: context.filesDir, "AutoFlow").apply { mkdirs() }

    /** Files are limited to AutoFlow's own folder (Android/data/<app>/files/AutoFlow): no broad storage permission. */
    private fun sandboxed(path: String): File {
        val root = sandboxRoot()
        val rel = path.removePrefix("/").removePrefix("AutoFlow/")
        val f = File(root, rel).canonicalFile
        val base = root.canonicalPath
        // Compare whole path segments: a plain prefix test would accept a sibling such as "AutoFlowOther".
        if (f.path != base && !f.path.startsWith(base + File.separator)) {
            throw BackendException("on Android, flows can only use files inside AutoFlow's own folder", ErrorCategory.PERMISSION)
        }
        return f
    }

    private suspend fun file(a: InputAction.FileOp): Value? = withContext(Dispatchers.IO) {
        val f = sandboxed(a.path)
        when (a.op) {
            "read" -> {
                if (!f.isFile) throw BackendException("file not found: ${a.path}", ErrorCategory.TARGET)
                // Same cap as the desktop engine (MAX_BODY in actions.rs): a huge file must fail the step, not run
                // the process (and with it the accessibility service) out of memory.
                if (f.length() > MAX_FILE_READ_BYTES) {
                    throw BackendException("file is larger than ${MAX_FILE_READ_BYTES / 1024 / 1024} MB", ErrorCategory.ACTION)
                }
                Value.Str(f.readText().removePrefix("\uFEFF")) // the byte order mark Windows programs write is not text
            }
            "write" -> { f.parentFile?.mkdirs(); f.writeText(a.content ?: ""); null }
            "append" -> { f.parentFile?.mkdirs(); f.appendText(a.content ?: ""); null }
            "exists" -> Value.of(f.exists())
            "delete" -> { f.delete(); null }
            "copy", "move" -> {
                val dest = sandboxed(a.dest ?: throw BackendException("${a.op} needs a destination", ErrorCategory.VALIDATION))
                if (!f.isFile) throw BackendException("file not found: ${a.path}", ErrorCategory.TARGET)
                // Onto itself: copyTo would delete the file first and then have nothing left to copy.
                if (dest == f) return@withContext null
                dest.parentFile?.mkdirs()
                f.copyTo(dest, overwrite = true)
                if (a.op == "move") f.delete()
                null
            }
            else -> throw BackendException("unknown file operation ${a.op}", ErrorCategory.VALIDATION)
        }
    }
}

/** Largest file a `file read` step loads (MAX_BODY in crates/engine/src/actions.rs). */
private const val MAX_FILE_READ_BYTES = 10L * 1024 * 1024
/** How long an enabled accessibility service is given to connect after the process started. */
private const val SERVICE_WAIT_NS = 5_000_000_000L

private const val MAX_HTTP_BYTES = 10L * 1024 * 1024

/** Text of a response in the charset its Content-Type names (older Korean and Japanese sites), else UTF-8. */
internal fun decodeBody(bytes: ByteArray, contentType: String?): String {
    val name = contentType?.split(';')?.drop(1)?.firstNotNullOfOrNull { p ->
        p.split('=', limit = 2).takeIf { it.size == 2 && it[0].trim().equals("charset", ignoreCase = true) }?.get(1)?.trim()?.trim('"')
    }
    // What pages named so really use, as in browsers and the Windows app: more letters than the plain standard has.
    val wider = when (name?.lowercase()) {
        "euc-kr", "ks_c_5601-1987", "ksc5601" -> listOf("x-windows-949", "windows-949", "ms949", "cp949")
        "shift_jis", "shift-jis", "sjis" -> listOf("windows-31j", "ms932")
        "iso-8859-1", "latin1", "us-ascii" -> listOf("windows-1252")
        else -> emptyList()
    }
    val mark = when {
        bytes.size < 2 -> null
        bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte() -> Charsets.UTF_16LE
        bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte() -> Charsets.UTF_16BE
        else -> null
    }
    val charset = mark ?: (wider + listOfNotNull(name)).firstNotNullOfOrNull { runCatching { java.nio.charset.Charset.forName(it) }.getOrNull() } ?: Charsets.UTF_8
    return String(bytes, charset).removePrefix("\uFEFF")
}
