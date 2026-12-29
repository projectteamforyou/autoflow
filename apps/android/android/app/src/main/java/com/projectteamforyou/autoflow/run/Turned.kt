package com.projectteamforyou.autoflow.run

import androidx.annotation.StringRes
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.Flow
import com.projectteamforyou.autoflow.engine.ScreenInfo
import com.projectteamforyou.autoflow.engine.Step
import com.projectteamforyou.autoflow.engine.Target

/**
 * What to say when [flow] was made with the phone held the other way than it is [now]; null when it was not, or cannot be
 * told. Not from [Flow.screen] alone: a game is recorded lying down, and by the time the recording is saved the phone may
 * stand upright again. The places themselves show it: one is off the screen now, and all are on it once it is turned. As
 * the app may turn the screen by itself later on, it has to be the very first place, or the recorded screen says so, too.
 */
@StringRes
internal fun turnHint(flow: Flow, now: ScreenInfo): Int? {
    if (now.width == now.height) return null
    val rec = flow.screen
    val turned = rec != null && rec.width == now.height && rec.height == now.width
    // Made on another phone, or on a PC.
    if (rec != null && !turned && (rec.width != now.width || rec.height != now.height)) return null
    val places = ArrayList<Pair<Double, Double>>()
    touched(flow.steps, places)
    if (places.isEmpty()) return null
    fun fits(p: Pair<Double, Double>, w: Int, h: Int) = p.first < w && p.second < h
    if (places.all { fits(it, now.width, now.height) } || !places.all { fits(it, now.height, now.width) }) return null
    if (!turned && fits(places[0], now.width, now.height)) return null
    return if (now.width > now.height) R.string.made_upright else R.string.made_sideways
}

/** The places touched in the app the run starts in, in order, in px of the screen. False: another app is opened from here on. */
private fun touched(steps: List<Step>, into: MutableList<Pair<Double, Double>>): Boolean {
    for (s in steps) {
        if (s.meta.disabled) continue
        if (s.type == "launchApp" || s.type == "openUrl" || s.type == "androidGlobal" || s is Step.RunFlow) return false
        if (s is Step.Click || s is Step.Drag || s is Step.Scroll) for (t in s.targets()) when {
            t is Target.Point && t.space == "screen" -> into.add(t.x to t.y)
            t is Target.Region && t.space == "screen" -> into.add(t.x + t.w / 2 to t.y + t.h / 2)
        }
        for (c in s.children()) if (!touched(c, into)) return false
    }
    return true
}
