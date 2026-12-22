package com.projectteamforyou.autoflow.support

import com.projectteamforyou.autoflow.engine.Flow
import com.projectteamforyou.autoflow.engine.FlowParser

const val WAIT = """{"id":"w","type":"wait","ms":60000}"""

/** A complete flow document as the web app sends it. */
fun flowJson(id: String, steps: String = WAIT, trigger: String = """{"type":"manual"}""", cooldownMs: Long = 0, hotkeys: String = """{"stop":{"key":"Escape","modifiers":["ctrl"]}}""") =
    """{"schemaVersion":"1.0","id":"$id","name":"$id","targets":["android"],"trigger":$trigger,"steps":[$steps],"hotkeys":$hotkeys,"limits":{"cooldownMs":$cooldownMs,"preventOverlap":true,"countdownMs":0},"createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}"""

fun flow(id: String, steps: String = WAIT): Flow = FlowParser.parse(flowJson(id, steps))
