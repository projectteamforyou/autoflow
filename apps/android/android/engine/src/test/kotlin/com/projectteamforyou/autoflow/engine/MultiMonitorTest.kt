package com.projectteamforyou.autoflow.engine

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Humanize jitter stays on the display of the point it jitters (`keepOnDisplay`, same rule in engine.ts and engine.rs). */
class MultiMonitorTest {
    private val main = DisplayInfo("\\\\.\\DISPLAY1", "main", true, Target.Rect(0.0, 0.0, 1920.0, 1080.0))
    private val side = DisplayInfo("\\\\.\\DISPLAY2", "side", false, Target.Rect(-2560.0, -200.0, 2560.0, 1440.0), scale = 1.5)
    private val desk = listOf(main, side)

    @Test fun keepOnDisplayClampsToTheMonitorOfTheUnjitteredPoint() {
        assertEquals(-1.0 to 505.0, keepOnDisplay(desk, -1.0 to 500.0, 4.0 to 505.0))
        assertEquals(0.0 to 495.0, keepOnDisplay(desk, 0.0 to 500.0, -5.0 to 495.0))
        assertEquals(-2560.0 to -200.0, keepOnDisplay(desk, -2560.0 to -200.0, -2565.0 to -205.0))
        assertEquals(105.0 to -95.0, keepOnDisplay(desk, 100.0 to -100.0, 105.0 to -95.0))
    }

    @Test fun humanizedEdgeClicksStayOnTheirMonitor() = runBlocking {
        val flow = FlowParser.parse(
            """{"schemaVersion":"1.0","id":"f_mm","name":"t","humanize":{"offsetPx":5,"delayMs":0},"steps":[
              {"id":"a","type":"click","target":{"kind":"point","x":2559,"y":1439,"space":"display","display":"\\\\.\\DISPLAY2"}},
              {"id":"b","type":"click","target":{"kind":"point","x":0,"y":0,"space":"screen"}}
            ],"createdAt":"2026-12-14T00:00:00.000Z","updatedAt":"2026-12-14T00:00:00.000Z"}""",
        )
        for ((rnd, want) in listOf(0.0 to listOf(-6 to 1234, 0 to 0), 0.9999 to listOf(-1 to 1239, 5 to 5))) {
            val backend = FakeBackend(platform = Platform.WINDOWS, screenInfo = ScreenInfo(1920, 1080, 1.0), displayList = desk)
            val r = FlowRun(flow, backend, RunOptions(clock = VirtualClock(0), skipCountdown = true, random = { rnd })).start()
            assertEquals(r.error?.message, RunStatus.COMPLETED, r.status)
            val clicks = backend.effects.filter { it.action is InputAction.Click }.map { it.points[0] }
            assertEquals(want, clicks)
            assertTrue(onDisplay(side.bounds, clicks[0].first.toDouble(), clicks[0].second.toDouble()))
        }
    }
}
