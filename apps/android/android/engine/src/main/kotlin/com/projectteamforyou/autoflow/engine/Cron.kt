package com.projectteamforyou.autoflow.engine

import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit

/**
 * Standard 5-field cron (minute hour day-of-month month day-of-week) in the device's local time zone, as used by
 * schedule triggers. Supports `*`, numbers, ranges `a-b`, steps `*&#47;n` / `a-b/n`, lists, and JAN–DEC / SUN–SAT names.
 * Day-of-week accepts 0–7 (0 and 7 are Sunday). When both day fields are restricted, either may match (Vixie cron).
 */
class Cron private constructor(
    private val minutes: BooleanArray,
    private val hours: BooleanArray,
    private val days: BooleanArray,
    private val months: BooleanArray,
    private val weekdays: BooleanArray,
    private val domRestricted: Boolean,
    private val dowRestricted: Boolean,
) {
    companion object {
        private val MONTHS = listOf("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")
        private val DAYS = listOf("SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT")
        private val MACROS = mapOf(
            "@hourly" to "0 * * * *", "@daily" to "0 0 * * *", "@midnight" to "0 0 * * *", "@weekly" to "0 0 * * 0",
            "@monthly" to "0 0 1 * *", "@yearly" to "0 0 1 1 *", "@annually" to "0 0 1 1 *",
        )

        /** The white space the Windows engine and the editor split on; `\s` alone means different things on Android and a JVM. */
        private val WHITE_SPACE = Regex("[\\s\\u0085\\u00a0\\u2028\\u2029\\u202f\\u205f\\u3000\\u1680\\u2000-\\u200a]+")

        fun parse(expr: String): Cron {
            val src = MACROS[expr.trim().lowercase()] ?: expr.trim()
            val f = src.split(WHITE_SPACE)
            require(f.size == 5) { "cron needs 5 fields (minute hour day month weekday), got ${f.size}" }
            val dow = field(f[4], 0, 7, DAYS)
            if (dow[7]) dow[0] = true
            return Cron(
                field(f[0], 0, 59), field(f[1], 0, 23), field(f[2], 1, 31), field(f[3], 1, 12, MONTHS, offset = 1), dow.copyOf(7),
                domRestricted = f[2] != "*" && f[2] != "?", dowRestricted = f[4] != "*" && f[4] != "?",
            )
        }

        private fun value(token: String, names: List<String>?, offset: Int): Int {
            names?.indexOf(token.uppercase())?.takeIf { it >= 0 }?.let { return it + offset }
            return number(token) ?: throw IllegalArgumentException("invalid cron value \"$token\"")
        }

        /** ASCII digits with an optional `+`, like the Windows engine and the editor's check (`toInt` also takes `-5` and `３`). */
        private fun number(token: String): Int? {
            val digits = token.removePrefix("+")
            if (digits.isEmpty() || !digits.all { it in '0'..'9' }) return null
            return digits.toLongOrNull()?.takeIf { it <= 0xFFFFFFFFL }?.coerceAtMost(Int.MAX_VALUE.toLong())?.toInt()
        }

        /** The two sides of `a/b` or `a-b`; a third part is a typo, not something to drop silently. */
        private fun sides(text: String, separator: Char): Pair<String, String?> {
            val p = text.split(separator)
            require(p.size <= 2) { "too many \"$separator\" in cron field \"$text\"" }
            return p[0] to p.getOrNull(1)
        }

        private fun field(spec: String, min: Int, max: Int, names: List<String>? = null, offset: Int = 0): BooleanArray {
            val out = BooleanArray(max + 1)
            for (part in spec.split(',')) {
                require(part.isNotEmpty()) { "empty cron list item" }
                val (range, stepText) = sides(part, '/')
                val step = stepText?.let(::number)?.takeIf { it > 0 } ?: if (stepText == null) 1 else throw IllegalArgumentException("invalid cron step \"$stepText\"")
                val (lo, hi) = when {
                    range == "*" || range == "?" -> min to max
                    range.contains('-') -> sides(range, '-').let { (a, b) -> value(a, names, offset) to value(b!!, names, offset) }
                    else -> value(range, names, offset).let { it to if (stepText != null) max else it }
                }
                require(lo in min..max && hi in min..max && lo <= hi) { "cron value out of range in \"$part\" ($min-$max)" }
                for (v in lo..hi step step) out[v] = true
            }
            return out
        }
    }

    /** Runs in every hour: such a schedule goes on through the hour that comes twice in autumn. */
    private val everyHour = (0..23).all { hours[it] }

    private fun dayMatches(t: LocalDate): Boolean {
        val dom = days[t.dayOfMonth]
        val dow = weekdays[t.dayOfWeek.value % 7]
        return when {
            domRestricted && dowRestricted -> dom || dow
            domRestricted -> dom
            dowRestricted -> dow
            else -> true
        }
    }

    /**
     * The first minute of [day]. Not `truncatedTo(DAYS).plusDays(1)`: where the clocks change at midnight (Cairo, Beirut,
     * Santiago) that keeps the 01:00 a missing 00:00 was moved to, and a 00:30 schedule would be skipped the day after.
     */
    private fun startOf(t: ZonedDateTime, day: LocalDate): ZonedDateTime = day.atStartOfDay(t.zone)

    /**
     * The first matching minute strictly after [after], or null if none within ~5 years (e.g. "0 0 31 2 *"). A time in
     * the hour skipped in spring (02:30) counts as the moment the clocks change, like in the Windows engine.
     */
    fun next(after: ZonedDateTime): ZonedDateTime? {
        val found = nextMatch(after)
        val until = (found ?: after.plusYears(5)).toInstant()
        val rules = after.zone.rules
        var change = rules.nextTransition(after.toInstant())
        while (change != null && change.instant.isBefore(until)) {
            if (change.isGap && change.duration.toMinutes() in 10..120 && matchesBetween(change.dateTimeBefore, change.dateTimeAfter)) {
                return change.instant.atZone(after.zone)
            }
            change = rules.nextTransition(change.instant)
        }
        return found
    }

    private fun matchesBetween(from: LocalDateTime, to: LocalDateTime): Boolean {
        var t = from
        while (t.isBefore(to)) {
            if (minutes[t.minute] && hours[t.hour] && months[t.monthValue] && dayMatches(t.toLocalDate())) return true
            t = t.plusMinutes(1)
        }
        return false
    }

    private fun nextMatch(after: ZonedDateTime): ZonedDateTime? {
        var t = after.truncatedTo(ChronoUnit.MINUTES).plusMinutes(1)
        val limit = after.plusYears(5)
        while (t.isBefore(limit)) {
            if (!months[t.monthValue]) {
                t = startOf(t, t.toLocalDate().withDayOfMonth(1).plusMonths(1))
                continue
            }
            if (!dayMatches(t.toLocalDate())) {
                t = startOf(t, t.toLocalDate().plusDays(1))
                continue
            }
            if (!hours[t.hour]) {
                // Real minutes to the next full hour: truncating first jumps back over a 30-minute clock change
                // (Lord Howe Island) and would loop for ever.
                t = t.plusMinutes(60L - t.minute)
                continue
            }
            if (!minutes[t.minute]) {
                t = t.plusMinutes(1)
                continue
            }
            // When the clocks go back, the same wall-clock minute comes round again (01:30 twice): a fixed-time
            // schedule fires once, like the Windows engine (schedule.rs).
            if (!everyHour && t.zone.rules.getValidOffsets(t.toLocalDateTime()).let { it.size == 2 && t.offset == it[1] }) {
                t = t.plusMinutes(1)
                continue
            }
            return t
        }
        return null
    }
}
