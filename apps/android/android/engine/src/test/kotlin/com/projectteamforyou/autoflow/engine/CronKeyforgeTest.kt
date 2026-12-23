package com.projectteamforyou.autoflow.engine

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset
import java.time.ZonedDateTime

class CronKeyforgeTest {
    private fun at(s: String) = ZonedDateTime.parse(s)
    private val t0 = ZonedDateTime.of(2026, 10, 19, 9, 30, 15, 0, ZoneOffset.UTC) // Monday

    @Test fun cronNext() {
        assertEquals(at("2026-10-19T09:31Z"), Cron.parse("* * * * *").next(t0))
        assertEquals(at("2026-10-19T09:45Z"), Cron.parse("*/15 * * * *").next(t0))
        assertEquals(at("2026-10-20T08:00Z"), Cron.parse("0 8 * * *").next(t0))
        assertEquals(at("2026-10-24T22:00Z"), Cron.parse("0 22 * * SAT").next(t0))
        assertEquals(at("2026-10-19T17:00Z"), Cron.parse("0 9-17 * * 1-5").next(at("2026-10-19T16:00Z")))
        assertEquals(at("2026-10-26T09:00Z"), Cron.parse("0 9 * * 1").next(t0))
        assertEquals(at("2026-11-01T00:00Z"), Cron.parse("@monthly").next(t0))
        assertEquals(at("2026-10-25T00:00Z"), Cron.parse("0 0 * * 7").next(t0))
        // day-of-month OR day-of-week when both are restricted
        assertEquals(at("2026-10-20T00:00Z"), Cron.parse("0 0 1 * TUE").next(t0))
        assertNull(Cron.parse("0 0 31 2 *").next(t0))
        assertTrue(runCatching { Cron.parse("61 * * * *") }.isFailure)
        assertTrue(runCatching { Cron.parse("* * *") }.isFailure)
    }

    @Test fun keyforgeProfiles() {
        val json = Json.parseToJsonElement(
            """[
            {"id":"base","name":"Base","priority":0,"rules":[],"layers":[{"id":"l","name":"L","mappings":[
              {"id":"m1","from":{"kind":"key","key":"F1","modifiers":[]},"to":{"kind":"text","text":"hello"}},
              {"id":"m2","from":{"kind":"mouse","button":"x1"},"to":{"kind":"key","key":"a"}}]}],
             "textExpansions":[{"id":"t","abbreviation":"brb","text":"be right back"}]},
            {"id":"chat","name":"Chat","priority":20,"rules":[{"kind":"app","app":"com.chat"}],"layers":[{"id":"l","name":"L","mappings":[
              {"id":"m3","from":{"kind":"key","key":"S","modifiers":["alt","ctrl"]},"to":{"kind":"flow","flowId":"f1"}}]}]}
            ]""",
        )
        val (profiles, warnings) = Keyforge.parse(json)
        assertEquals(2, profiles.size)
        assertEquals(listOf("f1"), listOf(profiles[1].mappings.single().to.json["flowId"].toString().trim('"')))
        assertEquals("ctrl+alt+s", profiles[1].mappings.single().combo)
        assertTrue(warnings.any { it.contains("m2") })
        assertTrue(warnings.any { it.contains("text expansion") })
        assertEquals("base", Keyforge.resolveActive(profiles, Keyforge.Context(app = "com.other"))?.id)
        assertEquals("chat", Keyforge.resolveActive(profiles, Keyforge.Context(app = "com.chat"))?.id)
        assertEquals("space", Keyforge.comboKey(" ", emptyList()))
        assertEquals("ctrl+alt+escape", Keyforge.comboKey("Escape", listOf("alt", "ctrl")))
    }

    @Test
    fun aFixedTimeScheduleFiresOnceWhenTheClocksGoBack() {
        // Europe/Berlin, 2026-10-25: 02:00–02:59 local happens twice (CEST then CET).
        val zone = java.time.ZoneId.of("Europe/Berlin")
        val cron = Cron.parse("30 2 * * *")
        val first = cron.next(java.time.ZonedDateTime.of(2026, 10, 25, 1, 0, 0, 0, zone))!!
        org.junit.Assert.assertEquals(java.time.LocalDateTime.of(2026, 10, 25, 2, 30), first.toLocalDateTime())
        val second = cron.next(first)!!
        // Not 02:30 again an hour later: the next run is the next day.
        org.junit.Assert.assertEquals(java.time.LocalDateTime.of(2026, 10, 26, 2, 30), second.toLocalDateTime())
        // Several times in that hour: each of them once.
        var t = java.time.ZonedDateTime.of(2026, 10, 25, 1, 0, 0, 0, zone)
        val twice = (1..3).map { Cron.parse("0,30 2 * * *").next(t)!!.also { n -> t = n }.toLocalDateTime().toString() }
        org.junit.Assert.assertEquals(listOf("2026-10-25T02:00", "2026-10-25T02:30", "2026-10-26T02:00"), twice)
        // An every-minute schedule keeps running through the repeated hour.
        val every = Cron.parse("* * * * *")
        val lastFirstPass = java.time.ZonedDateTime.ofLocal(java.time.LocalDateTime.of(2026, 10, 25, 2, 59), zone, java.time.ZoneOffset.ofHours(2))
        org.junit.Assert.assertEquals(java.time.LocalDateTime.of(2026, 10, 25, 2, 0), every.next(lastFirstPass)!!.toLocalDateTime())
    }

    private fun inZone(zone: String, y: Int, mo: Int, d: Int, h: Int, mi: Int) = ZonedDateTime.of(y, mo, d, h, mi, 0, 0, java.time.ZoneId.of(zone))

    @Test(timeout = 10_000) fun aHalfHourClockChangeDoesNotLoopForever() {
        // Lord Howe Island moves by 30 minutes: "next full hour" used to land on the same hour again and again.
        val next = Cron.parse("0 12 * * *").next(inZone("Australia/Lord_Howe", 2026, 10, 4, 1, 45))!!
        assertEquals(java.time.LocalDateTime.of(2026, 10, 4, 12, 0), next.toLocalDateTime())
        val back = Cron.parse("0 12 * * *").next(inZone("Australia/Lord_Howe", 2026, 4, 5, 1, 45))!!
        assertEquals(java.time.LocalDateTime.of(2026, 4, 5, 12, 0), back.toLocalDateTime())
    }

    @Test fun aTimeInTheSkippedHourRunsWhenTheClocksChange() {
        // New York, 2026-03-08: 01:59 is followed by 03:00.
        val from = inZone("America/New_York", 2026, 3, 7, 12, 0)
        val daily = Cron.parse("30 2 * * *")
        val first = daily.next(from)!!
        assertEquals(java.time.LocalDateTime.of(2026, 3, 8, 3, 0), first.toLocalDateTime())
        assertEquals(java.time.LocalDateTime.of(2026, 3, 9, 2, 30), daily.next(first)!!.toLocalDateTime())
        // Not for schedules that have no time in that hour.
        assertEquals(java.time.LocalDateTime.of(2026, 3, 8, 3, 30), Cron.parse("30 3 * * *").next(from.plusHours(14))!!.toLocalDateTime())
        assertEquals(java.time.LocalDateTime.of(2026, 3, 9, 2, 30), Cron.parse("30 2 * * MON").next(from)!!.toLocalDateTime())
        // Every hour: no hour is lost when the clocks go back, none is made up when they go forward.
        val hourly = Cron.parse("0 * * * *")
        var t = inZone("America/New_York", 2026, 11, 1, 0, 0)
        val hours = (1..4).map { hourly.next(t)!!.also { n -> t = n }.toInstant().toString() }
        assertEquals(listOf("2026-11-01T05:00:00Z", "2026-11-01T06:00:00Z", "2026-11-01T07:00:00Z", "2026-11-01T08:00:00Z"), hours)
        assertEquals("2026-03-08T07:00:00Z", hourly.next(inZone("America/New_York", 2026, 3, 8, 1, 30))!!.toInstant().toString())
    }

    @Test fun aDayWithoutMidnightKeepsItsEarlyRuns() {
        // Egypt skips 00:00-00:59 on the last Friday of April; 01:30 still happens that day.
        val next = Cron.parse("30 1 * * *").next(inZone("Africa/Cairo", 2026, 4, 23, 12, 0))!!
        assertEquals(java.time.LocalDateTime.of(2026, 4, 24, 1, 30), next.toLocalDateTime())
        // The day after must not lose its first half hour.
        val early = Cron.parse("30 0 25 4 *").next(inZone("Africa/Cairo", 2026, 4, 23, 12, 0))!!
        assertEquals(java.time.LocalDateTime.of(2026, 4, 25, 0, 30), early.toLocalDateTime())
    }

    @Test fun malformedCronFieldsAreRefused() {
        for (bad in listOf("*/2/3 * * * *", "1-2-3 * * * *", "-5 * * * *", "３ * * * *", "1- * * * *", "*/0 * * * *", "a * * * *")) {
            assertTrue(bad, runCatching { Cron.parse(bad) }.isFailure)
        }
        assertEquals(at("2026-10-19T09:32Z"), Cron.parse("*/2\u00a0* * * *").next(t0))
    }

    @Test fun overnightWindowsBelongToTheDayTheyStart() {
        fun on(from: String, to: String, day: Int, at: ZonedDateTime): Boolean {
            val json = Json.parseToJsonElement("""[{"id":"p","layers":[],"rules":[{"kind":"time","from":"$from","to":"$to","days":[$day]}]}]""")
            return Keyforge.resolveActive(Keyforge.parse(json).first, Keyforge.Context(now = at)) != null
        }
        // 2026-01-02 is a Friday.
        assertTrue(on("22:00", "06:00", 5, at("2026-01-02T23:00Z")))
        assertTrue(on("22:00", "06:00", 5, at("2026-01-03T05:59Z")))
        assertTrue(!on("22:00", "06:00", 5, at("2026-01-03T06:00Z")))
        assertTrue(!on("22:00", "06:00", 5, at("2026-01-02T03:00Z")))
        assertTrue(on("22:00", "06:00", 6, at("2026-01-04T01:00Z")))
        assertTrue(on("00:00", "00:00", 5, at("2026-01-02T12:00Z")))
        assertTrue(!on("00:00", "00:00", 5, at("2026-01-03T12:00Z")))
    }
}
