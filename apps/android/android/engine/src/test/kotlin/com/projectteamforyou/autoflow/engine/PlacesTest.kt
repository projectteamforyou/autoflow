package com.projectteamforyou.autoflow.engine

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Places worked out when the step runs and places beside a picture: what the conformance cases do not cover. */
class PlacesTest {
    private fun flow(vararg steps: String) = FlowParser.parse(
        """{"schemaVersion":"1.0","id":"f","name":"t","createdAt":"2026-10-19T00:00:00.000Z","updatedAt":"2026-10-19T00:00:00.000Z","steps":[${steps.joinToString(",")}]}""",
    )

    private fun click(target: String) = """{"id":"c","type":"click","target":$target}"""

    private fun issues(target: String): List<String> = try {
        flow(click(target))
        emptyList()
    } catch (e: FlowParseException) {
        e.issues.map { it.path }
    }

    @Test fun newTargetsAreCheckedLikeInZod() {
        assertEquals(Target.Calc("a", "b"), flow(click("""{"kind":"calc","x":"a","y":"b"}""")).steps[0].targets()[0])
        assertEquals(
            Target.Near(Target.Image("a", 0.8, null, DisplayRef.Index(1)), -5000, 5000),
            flow(click("""{"kind":"near","ref":"a","confidence":0.8,"display":{"index":1},"dx":-5000,"dy":5000}""")).steps[0].targets()[0],
        )
        assertEquals(listOf("steps.0.target.space"), issues("""{"kind":"calc","x":"a","y":"b","space":"window"}"""))
        assertEquals(listOf("steps.0.target.x"), issues("""{"kind":"calc","x":"${"a".repeat(2001)}","y":"b"}"""))
        assertEquals(listOf("steps.0.target.dx", "steps.0.target.dy"), issues("""{"kind":"near","ref":"a","dx":-5001,"dy":5001}"""))
        assertEquals(listOf("steps.0.target.confidence"), issues("""{"kind":"near","ref":"a","dx":1,"dy":1,"confidence":0.1}"""))
        for (bad in listOf(
            """{"kind":"calc","x":1,"y":"b"}""", """{"kind":"calc","x":"1"}""", """{"kind":"near","ref":"a"}""",
            """{"kind":"near","ref":"a","dx":1.5,"dy":0}""", """{"kind":"near","dx":1,"dy":0}""",
        )) assertTrue(bad, issues(bad).isNotEmpty())
    }

    @Test fun pixelsOfAnotherScreenAreAskedAboutLikeThoseOfAPoint() {
        fun onScreen(target: String) = usesScreenCoordinates(flow(click(target)).steps)
        assertTrue(onScreen("""{"kind":"calc","x":"1","y":"1"}"""))
        assertEquals(false, onScreen("""{"kind":"calc","x":"1","y":"1","space":"normalized"}"""))
        assertEquals(false, onScreen("""{"kind":"near","ref":"a","dx":1,"dy":1}"""))
    }

    @Test fun aPauseWhileAPictureIsLookedForHoldsTheTapBesideIt() = runBlocking {
        val looking = CompletableDeferred<Unit>()
        val found = CompletableDeferred<Unit>()
        val seen = java.util.Collections.synchronizedList(ArrayList<String>())
        val backend = object : Backend {
            override val platform = Platform.ANDROID
            override suspend fun confirm(message: String) = true
            override suspend fun perform(action: InputAction): Value? {
                seen.add(if (action is InputAction.Click) action.target.toString() else action.type)
                if (action !is InputAction.FindImage) return null
                looking.complete(Unit)
                found.await()
                return Value.list(Value.of(seen.size * 100), Value.of(5))
            }
        }
        val run = FlowRun(flow(click("""{"kind":"near","ref":"a","dx":7,"dy":-1}""")), backend, RunOptions(skipCountdown = true))
        val job = async(Dispatchers.Default) { run.start() }
        looking.await()
        run.pause()
        found.complete(Unit)
        delay(200)
        assertEquals("no tap while paused", listOf("findImage"), seen.toList())
        run.resume()
        assertEquals(RunStatus.COMPLETED, job.await().status)
        assertEquals(listOf("findImage", "findImage", Target.Point(207.0, 4.0, "screen").toString()), seen.toList())
    }

    @Test fun windowFunctionsAreRefusedWhereNothingCanAnswer() {
        val f = flow(
            """{"id":"a","type":"if","condition":{"expr":"windowOpen(\"x\")"},"then":[{"id":"b","type":"log","message":"{{ 1 + len(str(windowOpen(\"y\"))) }}"}]}""",
            """{"id":"c","type":"setVar","name":"v","value":"windowActive(\"x\")"}""",
            """{"id":"d","type":"log","message":"windowOpen(\"x\") {{ \"windowOpen(1)\" }}"}""",
            """{"id":"e","type":"drag","from":{"kind":"point","x":1,"y":1},"to":{"kind":"calc","x":"1","y":"windowOpen(\"x\") ? 1 : 2"}}""",
        )
        fun notes(p: Platform) = compatibility(f.steps, p).map { it.stepId to it.noteKey }
        assertEquals(listOf("a", "b", "e").map { it to "cap.windowOpen.android" }, notes(Platform.ANDROID))
        assertEquals(listOf("a", "b", "c", "e").map { it to "cap.sandbox" }, notes(Platform.WEB))
        assertEquals(emptyList<Any>(), notes(Platform.WINDOWS))
        val near = flow("""{"id":"n","type":"drag","from":{"kind":"near","ref":"a","dx":0,"dy":0},"to":{"kind":"point","x":1,"y":1}}""")
        assertEquals(listOf("n" to "cap.native"), compatibility(near.steps, Platform.WEB).map { it.stepId to it.noteKey })
        // As deep as an expression may be: no stack overflow while looking for a call.
        assertTrue(callsFunction("1" + "+1".repeat(990) + "+windowOpen(1)", "windowOpen"))
    }

    @Test fun aBackendErrorKeepsItsCategoryThroughAnExpression() = runBlocking {
        val backend = object : Backend {
            override val platform = Platform.ANDROID
            override suspend fun confirm(message: String) = true
            override suspend fun perform(action: InputAction): Value? = null
            override fun windowIs(q: String, active: Boolean): Boolean = throw BackendException("only on Windows", ErrorCategory.UNSUPPORTED)
        }
        val r = FlowRun(flow("""{"id":"v","type":"setVar","name":"v","value":"windowActive(\"x\")"}"""), backend, RunOptions(skipCountdown = true)).start()
        assertEquals(ErrorCategory.UNSUPPORTED, r.error?.category)
        assertEquals("v", r.error?.stepId)
    }
}
