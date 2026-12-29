// Writes fixtures/engine/conformance.json: engine-v2 scenarios (timeouts, retry backoff, step budget,
// humanization, secret masking) with the outcome produced by the TypeScript engine. The Rust
// (crates/engine/tests/conformance.rs) and Kotlin (engine ConformanceTest) executors replay every
// case and must produce the same status, error, virtual duration, counters, retry delays, timeouts,
// log lines and click coordinates.
//
// Multi-monitor cases add `displays` (reported in this order; engines sort them), scripted probe
// answers (`pixels` keyed "x,y" and `sceneHashes` keyed "x,y,w,h": each call takes the next value,
// the last one repeats; unknown keys answer #000000 / 0000000000000000) and expect the final `vars`
// and every probe in call order (`probes`: [x, y] pixels and [x, y, w, h] scene regions).
//
// Cases with `images` (ref → what each search answers in turn: the middle [x, y], or null) or `windows`
// ("active:name" / "open:name" → what each question answers in turn; others are false) also expect `finds`, every
// picture search in call order: [ref, confidence, timeoutMs, region or null].
//
// Also writes fixtures/engine/dhash.json: fixed RGB images with their dHash, which every engine's
// dHash implementation must reproduce bit for bit, plus pairwise similarities.
import { mkdirSync, writeFileSync } from "node:fs";
import { FlowRun, SandboxBackend, createVirtualClock, dhash, hashSimilarity, isLocalNetworkUrl, mulberry32, parseFlow } from "../dist/index.js";

const T = "2026-10-19T00:00:00.000Z";
const flow = (steps, extra = {}) => ({ schemaVersion: "1.0", id: "f_conf", name: "conformance", createdAt: T, updatedAt: T, steps, ...extra });
const click = (id, x = 100, y = 100, extra = {}) => ({ id, type: "click", target: { kind: "point", x, y, space: "screen" }, ...extra });
const wait = (id, ms, extra = {}) => ({ id, type: "wait", ms, ...extra });

const cases = [
  {
    name: "retry-exponential-capped",
    failFirst: { type: "click", count: 3 },
    flow: flow([click("c", 100, 100, { onError: { strategy: "retry", retries: 4, backoffMs: 100, backoff: "exponential", maxBackoffMs: 300 } })]),
  },
  {
    name: "retry-fixed-jitter",
    random: 0.5,
    failFirst: { type: "click", count: 2 },
    flow: flow([click("c", 100, 100, { onError: { strategy: "retry", retries: 2, backoffMs: 400, backoff: "fixed", jitter: 0.5 } })]),
  },
  {
    name: "retry-legacy-linear-exhausted",
    failFirst: { type: "click", count: 10 },
    flow: flow([click("c", 100, 100, { onError: { strategy: "retry", retries: 2, backoffMs: 250 } })]),
  },
  { name: "step-timeout", flow: flow([wait("w", 5000, { stepTimeoutMs: 1000 })]) },
  { name: "step-timeout-not-reached", flow: flow([wait("w", 1000, { stepTimeoutMs: 1000 }), click("c")]) },
  {
    name: "step-timeout-continue",
    flow: flow([wait("w", 5000, { stepTimeoutMs: 100, onError: { strategy: "continue" } }), click("c")]),
  },
  {
    name: "step-timeout-retried",
    flow: flow([wait("w", 5000, { stepTimeoutMs: 100, onError: { strategy: "retry", retries: 2, backoffMs: 10, backoff: "fixed" } })]),
  },
  {
    name: "step-timeout-caught",
    flow: flow([{ id: "t", type: "try", errorVar: "err", body: [wait("w", 5000, { stepTimeoutMs: 100 })], catch: [{ id: "l", type: "log", message: "caught: {{err}}" }] }]),
  },
  {
    name: "container-timeout-wins",
    flow: flow([
      {
        id: "loop",
        type: "loop",
        mode: "forever",
        stepTimeoutMs: 1000,
        body: [{ id: "t", type: "try", body: [wait("w", 300, { onError: { strategy: "retry", retries: 10, backoffMs: 1, backoff: "fixed" } })], catch: [] }],
      },
    ]),
  },
  {
    name: "wait-for-keeps-its-own-timeout",
    flow: flow([{ id: "wf", type: "waitFor", condition: { expr: "false" }, timeoutMs: 500, pollMs: 100, onError: { strategy: "continue" } }]),
  },
  // A poll interval longer than the timeout must not overshoot it: the last check lands on the deadline.
  {
    name: "wait-for-poll-longer-than-timeout",
    flow: flow([{ id: "wf", type: "waitFor", condition: { expr: "false" }, timeoutMs: 1000, pollMs: 60000 }]),
  },
  {
    name: "wait-for-poll-not-a-divisor",
    flow: flow([{ id: "wf", type: "waitFor", condition: { expr: "false" }, timeoutMs: 1000, pollMs: 300, onError: { strategy: "continue" } }, click("after")]),
  },
  {
    name: "max-steps",
    flow: flow([{ id: "l", type: "loop", mode: "forever", body: [{ id: "s", type: "setVar", name: "x", value: "1" }, wait("w", 10)] }], { limits: { maxSteps: 25 } }),
  },
  {
    name: "humanize-seeded",
    flow: flow([{ id: "l", type: "loop", mode: "count", count: 6, body: [click("c", 200, 300), { id: "n", type: "click", target: { kind: "point", x: 0.5, y: 0.5, space: "normalized" } }] }], {
      humanize: { offsetPx: 5, delayMs: 40, seed: 42 },
    }),
  },
  {
    name: "humanize-run-random",
    random: 0.75,
    flow: flow([{ id: "d", type: "drag", from: { kind: "point", x: 10, y: 10 }, to: { kind: "point", x: 50, y: 60 } }, { id: "k", type: "key", key: "a", repeat: 2 }], {
      humanize: { offsetPx: 4, delayMs: 20 },
    }),
  },
  {
    name: "log-masks-secrets",
    secrets: { api: "s3cr3t" },
    flow: flow([{ id: "l", type: "log", message: "key={{secret:api}} n={{1 + 1}}" }, { id: "t", type: "type", text: "{{secret:api}}" }]),
  },
  // --- found by the differential fuzzer: every engine must agree on these
  { name: "invalid-regex-is-an-expression-error", flow: flow([{ id: "v", type: "setVar", name: "x", value: `matches("a", "(")` }]) },
  {
    name: "invalid-regex-caught",
    flow: flow([{ id: "t", type: "try", errorVar: "err", body: [{ id: "v", type: "setVar", name: "x", value: `matches("a", "[")` }], catch: [{ id: "l", type: "log", message: "caught: {{err}}" }] }]),
  },
  // A recording writes typed braces this way; U+0085 is not JavaScript whitespace, so it is not trimmed.
  { name: "literal-braces-in-text", flow: flow([{ id: "ty", type: "type", text: '{{"{{"}}name}} {{ 1 + 1 }} {{}} { {3} }' }]) },
  { name: "placeholder-with-nel", flow: flow([{ id: "ty", type: "type", text: "{{\u00851}}" }]) },
  // Run inputs keep their JSON type: lists arrive as arrays, booleans as booleans; null means "not given".
  {
    name: "run-inputs-of-every-type",
    inputs: { text: "a,b", items: ["x", 2, true, ["n"]], none: null, on: true, off: false, yes: "true", n: "12.5", flag: true, extra: 1 },
    flow: flow([
      { id: "e", type: "forEach", list: "items", itemVar: "it", body: [{ id: "l", type: "log", message: "{{it}}" }] },
      { id: "i", type: "if", condition: { expr: "on && !off && yes" }, then: [{ id: "l2", type: "log", message: "{{text}} {{none}} {{n + flag}}" }] },
    ], {
      variables: [
        { name: "text", type: "string", initial: "z" },
        { name: "items", type: "list" },
        { name: "none", type: "string", initial: "kept" },
        { name: "on", type: "boolean" },
        { name: "off", type: "boolean", initial: true },
        { name: "yes", type: "boolean" },
        { name: "n", type: "number", initial: 1 },
        { name: "flag", type: "number" },
      ],
    }),
  },
  { name: "run-input-list-for-a-number", inputs: { n: [1, "a", null, false] }, flow: flow([click("c")], { variables: [{ name: "n", type: "number" }] }) },
  { name: "variable-not-a-number", flow: flow([click("c")], { variables: [{ name: "n", type: "number", initial: ["a", 1e21, 0.1] }] }) },
  {
    name: "numbers-as-text",
    flow: flow([{ id: "l", type: "log", message: "{{a}} {{b}} {{c}} {{d}}" }], {
      variables: [
        { name: "a", type: "number", initial: 0.18438315019011497 },
        { name: "b", type: "number", initial: 5e-324 },
        { name: "c", type: "number", initial: 1e21 },
        { name: "d", type: "list", initial: [5.684341886080802e-14, -0, "x"] },
      ],
    }),
  },
];

/* ------------------------------------------------------------ multi-monitor */

const display = (id, primary, x, y, w, h, scale = 1) => ({ id, name: id, primary, bounds: { x, y, w, h }, workArea: { x, y, w, h: h - 40 }, scale, orientation: w >= h ? "landscape" : "portrait" });
// Reported out of order on purpose. Canonical order: MAIN (primary), LEFT (x -1080), RIGHT (x 1920).
const DESK = [display("RIGHT", false, 1920, -200, 1280, 1024, 1.25), display("LEFT", false, -1080, 0, 1080, 1920), display("MAIN", true, 0, 0, 1920, 1080)];
const MAIN_ONLY = [display("MAIN", true, 0, 0, 1920, 1080)];
const pt = (x, y, space, extra = {}) => ({ kind: "point", x, y, space, ...extra });
const H = { lobby: "ffffffffffcfffff", reward: "000c0c0c0c0c0c00", battle: "a5a5a5a5a5a5a5a5" };
// Hashes 2 / 5 / 10 bits away from the live answer "f0f0f0f0f0f0f0f0".
const LIVE = "f0f0f0f0f0f0f0f0";
const SCENES = [
  { name: "near", region: { x: 0, y: 0, w: 1, h: 1 }, hash: "f0f0f0f0f0f0f0f3" },
  { name: "mid", region: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, display: "LEFT", hash: "f0f0f0f0f0f0f01f" },
  { name: "far", region: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, display: { index: 2 }, hash: "f0f0f0f0f0f00f03" },
];

cases.push(
  {
    name: "display-targets",
    displays: DESK,
    flow: flow([
      { id: "a", type: "click", target: pt(0.5, 0.25, "normalized", { display: "secondary" }) },
      { id: "b", type: "click", target: pt(10.5, 20.5, "display", { display: { index: 2 } }) },
      { id: "c", type: "click", target: pt(10.5, 7.5, "display", { display: "LEFT" }) },
      { id: "d", type: "click", target: pt(100, 100, "screen", { display: "primary" }) },
      { id: "e", type: "click", target: pt(0.5, 0.5, "normalized") },
      { id: "f", type: "click", target: { kind: "region", x: 0.25, y: 0.25, w: 0.5, h: 0.5, space: "normalized", display: "RIGHT" } },
      { id: "g", type: "drag", from: pt(0.1, 0.9, "normalized", { display: "LEFT" }), to: pt(5, 5, "display") },
    ]),
  },
  { name: "display-missing-fails", displays: DESK, flow: flow([click("ok"), { id: "x", type: "click", target: pt(0.5, 0.5, "normalized", { display: { index: 5 } }) }]) },
  {
    name: "display-missing-uses-primary",
    displays: MAIN_ONLY,
    flow: flow([{ id: "l", type: "loop", mode: "count", count: 2, body: [{ id: "c", type: "click", target: pt(0.25, 0.5, "normalized", { display: "secondary" }) }] }], { onMissingDisplay: "primary" }),
  },
  {
    name: "display-missing-asks-once",
    displays: MAIN_ONLY,
    flow: flow([{ id: "l", type: "loop", mode: "count", count: 2, body: [{ id: "c", type: "click", target: pt(3, 4, "display", { display: "RIGHT" }) }] }], { onMissingDisplay: "ask" }),
  },
  { name: "display-point-outside", displays: DESK, flow: flow([{ id: "o", type: "click", target: pt(2000, 10, "display", { display: "primary" }), onError: { strategy: "continue" } }, click("after")]) },
  {
    name: "stage-places-normalized-targets",
    displays: DESK,
    flow: flow(
      [
        { id: "s", type: "click", target: pt(0.5, 0.5, "normalized") },
        { id: "t", type: "click", target: pt(0.75, 0.1, "normalized") },
        { id: "u", type: "scroll", dy: 3, target: pt(1, 1, "display") },
        { id: "v", type: "click", target: pt(10, 10, "screen") },
      ],
      { stage: { display: "secondary" }, humanize: { offsetPx: 5, delayMs: 30, seed: 7 } },
    ),
  },
  { name: "stage-missing-fails-before-running", displays: MAIN_ONLY, flow: flow([click("never")], { stage: { display: "secondary" } }) },
  {
    name: "pixel-steps",
    displays: DESK,
    pixels: { "960,540": ["#2ECC71", "#2ecc71", "#102030"], "-540,960": ["#000000", "#000000", "#2ecc71"], "1984,-149": ["#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff"] },
    flow: flow([
      { id: "read", type: "pixelCheck", at: pt(0.5, 0.5, "normalized", { display: "primary" }), resultVar: "c" },
      { id: "cmp", type: "pixelCheck", at: pt(960, 540, "screen"), color: "#30d080", tolerance: 24, resultVar: "ok" },
      { id: "strict", type: "pixelCheck", at: pt(960, 540, "display"), color: "#30d080", tolerance: 4, resultVar: "strict" },
      { id: "wait", type: "waitForPixel", at: pt(0.5, 0.5, "normalized", { display: "secondary" }), color: "#2ecc71", pollMs: 100, timeoutMs: 1000 },
      { id: "gone", type: "waitForPixel", at: pt(0.05, 0.05, "normalized", { display: "RIGHT" }), color: "#FFFFFF", not: true, tolerance: 0, pollMs: 200, timeoutMs: 1000, onError: { strategy: "continue" } },
      { id: "log", type: "log", message: "c={{c}} ok={{ok}} strict={{strict}}" },
    ]),
  },
  // The check at the deadline still counts: the third probe (t=1000, not t=1400) sees the color.
  {
    name: "wait-for-pixel-final-check-at-deadline",
    displays: MAIN_ONLY,
    pixels: { "10,10": ["#000000", "#000000", "#ff0000"], "20,20": ["#000000"] },
    flow: flow([
      { id: "hit", type: "waitForPixel", at: pt(10, 10, "screen"), color: "#ff0000", tolerance: 0, pollMs: 700, timeoutMs: 1000 },
      { id: "miss", type: "waitForPixel", at: pt(20, 20, "screen"), color: "#ff0000", tolerance: 0, pollMs: 60000, timeoutMs: 500, onError: { strategy: "continue" } },
      { id: "log", type: "log", message: "done" },
    ]),
  },
  {
    name: "scene-conditions",
    displays: DESK,
    sceneHashes: { "-1080,0,1080,1920": [H.battle, H.battle, H.lobby, H.reward], "1952,-98,384,307": [H.lobby] },
    flow: flow(
      [
        { id: "w", type: "waitFor", condition: { scene: { name: "lobby" } }, pollMs: 100, timeoutMs: 1000 },
        { id: "if", type: "if", condition: { scene: { name: "lobby", not: true }, expr: "1 + 1 == 2" }, then: [{ id: "yes", type: "log", message: "not lobby any more" }], else: [{ id: "no", type: "log", message: "still lobby" }] },
        { id: "far", type: "if", condition: { scene: { name: "corner", minSimilarity: 0.5 } }, then: [{ id: "c1", type: "log", message: "corner" }], else: [] },
        { id: "loop", type: "loop", mode: "while", condition: { scene: { name: "reward", not: true } }, body: [wait("pause", 50)] },
      ],
      { stage: { display: "secondary" }, scenes: [{ name: "lobby", region: { x: 0, y: 0, w: 1, h: 1 }, hash: H.lobby }, { name: "reward", region: { x: 0, y: 0, w: 1, h: 1 }, hash: H.reward }, { name: "corner", display: { index: 2 }, region: { x: 0.025, y: 0.1, w: 0.3, h: 0.3 }, hash: H.lobby }] },
    ),
  },
  {
    name: "match-scene",
    displays: DESK,
    sceneHashes: { "0,0,1920,1080": [LIVE], "-810,960,540,480": [LIVE], "2048,-98,384,307": [LIVE] },
    flow: flow(
      [
        { id: "all", type: "matchScene", resultVar: "best", similarityVar: "sim" },
        { id: "strict", type: "matchScene", scenes: ["far", "mid"], minSimilarity: 0.95, resultVar: "none", similarityVar: "sim2" },
        { id: "two", type: "matchScene", scenes: ["far", "mid"], minSimilarity: 0.9, resultVar: "mid" },
        { id: "empty", type: "matchScene", scenes: [], resultVar: "nothing", similarityVar: "sim0" },
        { id: "log", type: "log", message: "{{best}} {{sim}} [{{none}}] {{sim2}} {{mid}} [{{nothing}}] {{sim0}}" },
      ],
      { scenes: SCENES },
    ),
  },
  {
    name: "scene-unknown-fails",
    displays: DESK,
    flow: flow([{ id: "m", type: "matchScene", scenes: ["ghost"], resultVar: "r" }], { scenes: SCENES }),
  },
  {
    // A flow called through "run flow" keeps its own stage, scenes and missing-display rule; the caller gets its own back.
    name: "called-flow-own-stage-and-scenes",
    displays: DESK,
    sceneHashes: { "0,0,1920,1080": [LIVE], "-810,960,540,480": [LIVE], "2048,-98,384,307": [LIVE] },
    library: [
      flow(
        [
          { id: "in", type: "click", target: pt(0.5, 0.5, "normalized") },
          { id: "px", type: "click", target: pt(10, 10, "display") },
          { id: "m", type: "matchScene", resultVar: "best" },
          { id: "gone", type: "click", target: pt(5, 5, "display", { display: { index: 7 } }) },
        ],
        { id: "f_called", stage: { display: "secondary", pauseOnTakeover: false }, scenes: SCENES, onMissingDisplay: "primary" },
      ),
      flow([{ id: "bare", type: "click", target: pt(0.25, 0.25, "normalized") }], { id: "f_bare" }),
    ],
    flow: flow(
      [
        { id: "a", type: "click", target: pt(0.5, 0.5, "normalized") },
        { id: "r", type: "runFlow", flowId: "f_called" },
        { id: "b", type: "click", target: pt(0.5, 0.5, "normalized") },
        { id: "r2", type: "runFlow", flowId: "f_bare" },
        { id: "gone2", type: "click", target: pt(5, 5, "display", { display: { index: 7 } }) },
      ],
      { stage: { display: "primary", pauseOnTakeover: false } },
    ),
  },
  {
    // "On error, go to s3" in a called flow stays in that flow, though the caller has a step s3, too.
    name: "called-flow-error-jump-stays-inside",
    library: [
      flow(
        [
          { id: "s1", type: "setVar", name: "x", value: "nope()", onError: { strategy: "goto", gotoStepId: "s3" } },
          { id: "s2", type: "log", message: "called: skipped" },
          { id: "s3", type: "log", message: "called: recovered" },
        ],
        { id: "f_jump" },
      ),
    ],
    flow: flow([
      { id: "s1", type: "runFlow", flowId: "f_jump" },
      { id: "s2", type: "log", message: "caller: important" },
      { id: "s3", type: "log", message: "caller: end" },
    ]),
  },
  {
    name: "loop-cooldown",
    flow: flow([
      { id: "a", type: "loop", mode: "count", count: 3, cooldownMs: 1000, indexVar: "i", body: [wait("w", 300), { id: "l", type: "log", message: "round {{i}}" }] },
      { id: "slow", type: "loop", mode: "count", count: 2, cooldownMs: 100, body: [wait("w2", 250)] },
      { id: "b", type: "loop", mode: "while", condition: { expr: "n < 2" }, cooldownMs: 500, body: [{ id: "inc", type: "setVar", name: "n", value: "n + 1" }] },
    ], { variables: [{ name: "n", type: "number", initial: 0 }] }),
  },
);

const calc = (x, y, extra = {}) => ({ kind: "calc", x, y, ...extra });
const near = (ref, dx, dy, extra = {}) => ({ kind: "near", ref, dx, dy, ...extra });
const at = (id, target, extra = {}) => ({ id, type: "click", target, ...extra });
const desk = [
  { id: "A", name: "A", primary: true, bounds: { x: 0, y: 0, w: 1920, h: 1080 }, workArea: { x: 0, y: 0, w: 1920, h: 1040 }, scale: 1, orientation: "landscape" },
  { id: "B", name: "B", primary: false, bounds: { x: 1920, y: -200, w: 1000, h: 800 }, workArea: { x: 1920, y: -200, w: 1000, h: 800 }, scale: 1, orientation: "landscape" },
];
const vars = (v) => ({ variables: Object.entries(v).map(([name, initial]) => ({ name, type: Array.isArray(initial) ? "list" : typeof initial, initial })) });
cases.push(
  // --- places worked out when the step runs
  {
    name: "calc-in-every-step",
    flow: flow([
      { id: "l", type: "loop", mode: "count", count: 3, indexVar: "i", body: [at("c", calc("100 + i * 40", "base + 0.5"))] },
      { id: "m", type: "move", target: calc("7", "8") },
      { id: "d", type: "drag", from: calc("1", "2"), to: calc('"3"', "' 4 '") },
      { id: "s", type: "scroll", dy: 120, target: calc("9", "10") },
      at("n", calc("i / 4", "0.5", { space: "normalized" })),
    ], vars({ base: 20 })),
  },
  {
    name: "calc-on-displays",
    displays: desk,
    flow: flow([
      at("n", calc("0.5", "0.25", { space: "normalized" })),
      at("d", calc("10", "20", { space: "display" })),
      at("e", calc("10", "20", { space: "display", display: "primary" })),
      at("s", calc("1930", "0")),
      at("o", calc("999 + 1", "20", { space: "display" })),
    ], { stage: { display: { index: 1 }, pauseOnTakeover: false } }),
  },
  { name: "calc-display-missing", displays: desk, flow: flow([at("c", calc("1", "1", { space: "display", display: "C" }))]) },
  { name: "calc-humanized", flow: flow([at("c", calc("200", "300")), at("n", calc("0.5", "0.5", { space: "normalized" }))], { humanize: { offsetPx: 5, delayMs: 0, seed: 42 } }) },
  // A place that cannot be worked out is an error, never 0.
  ...Object.entries({
    text: ['"abc"', "1"],
    blank: ["1", '" "'],
    nothing: ["none", "1"],
    "nothing-plus": ["none[0] + 40", "1"],
    "nothing-rounded": ["1", "round(none)"],
    "nothing-negative": ["1", "-none"],
    list: ["[1, 2]", "1"],
    truth: ["true", "1"],
    infinite: ['"Infinity"', "1"],
    far: ["1", "1000001"],
    unknown: ["nowhere", "1"],
    empty: ["", "1"],
    guarded: ["none ? none[0] + 40 : 5", "1"],
    joined: ['json("[7]", "[" + 0 + "]")', "1"],
  }).map(([what, [x, y]]) => ({ name: `calc-${what}`, flow: flow([{ id: "v", type: "setVar", name: "none", value: "null" }, at("c", calc(x, y))]) })),
  { name: "calc-error-caught", flow: flow([{ id: "t", type: "try", errorVar: "e", body: [at("c", calc("1 / 0", "1"))], catch: [{ id: "l", type: "log", message: "{{e}}" }] }]) },
  // --- places beside a picture
  {
    name: "near-in-every-step",
    images: { a: [[100, 200], [110, 210]], b: [[500, 500]] },
    flow: flow([
      at("c", near("a", 10, -20)),
      { id: "m", type: "move", target: near("a", 0, 0, { confidence: 0.75 }) },
      { id: "d", type: "drag", from: near("a", 1, 1, { region: { x: 1, y: 2, w: 300, h: 400 } }), to: near("b", -500, 5) },
      { id: "s", type: "scroll", dy: 120, target: near("b", 3, 4) },
      { id: "f", type: "findImage", target: { kind: "image", ref: "b" }, resultVar: "found", timeoutMs: 700 },
      at("k", calc("found[0] + 40", "found[1]")),
    ]),
  },
  {
    name: "near-on-a-display",
    images: { a: [[2000, 0]] },
    displays: desk,
    flow: flow([at("c", near("a", 5, 5, { display: { index: 1 } })), at("r", near("a", 5, 5, { display: { index: 1 }, region: { x: 10, y: 20, w: 30, h: 40 } })), at("x", near("a", 5, 5, { display: "C" }))]),
  },
  { name: "near-humanized", images: { a: [[100, 200]] }, flow: flow([at("c", near("a", 10, 20))], { humanize: { offsetPx: 5, delayMs: 0, seed: 7 } }) },
  { name: "near-not-found", images: { a: [null] }, flow: flow([at("c", near("a", 10, 20))]) },
  { name: "near-found-on-retry", images: { a: [null, null, [5, 6]] }, flow: flow([at("c", near("a", 1, 1), { onError: { strategy: "retry", retries: 3, backoffMs: 100 } })]) },
  // --- windows, asked anew every time and wherever an expression stands
  {
    name: "windows-everywhere",
    windows: { "active:Shop": [false, false, true], "open:setup": [true, true, false], "open:x": [true] },
    flow: flow([
      { id: "w", type: "waitFor", condition: { expr: 'windowActive("Shop")' }, pollMs: 50, timeoutMs: 1000 },
      { id: "l", type: "loop", mode: "while", condition: { expr: 'windowOpen("setup")' }, body: [wait("p", 50)] },
      { id: "i", type: "if", condition: { expr: 'windowOpen("none")' }, then: [{ id: "a", type: "log", message: "no" }], else: [{ id: "b", type: "log", message: 'yes {{windowOpen("x")}}' }] },
      { id: "s", type: "setVar", name: "v", value: 'windowActive("Shop") ? 3 : 4' },
      { id: "t", type: "type", text: '{{v}} {{windowOpen("setup")}}' },
      at("c", calc('windowOpen("x") ? 11 : 12', "v")),
      { id: "e", type: "setVar", name: "v", value: 'windowOpen("")' },
    ]),
  },
  {
    name: "windows-timeout",
    windows: {},
    flow: flow([{ id: "w", type: "waitFor", condition: { expr: 'windowActive("Shop")' }, pollMs: 50, timeoutMs: 1000 }]),
  },
  {
    name: "windows-not-simulated",
    flow: flow([{ id: "l", type: "log", message: '{{windowActive("a")}} {{windowOpen("b")}}' }, { id: "m", type: "log", message: '{{windowOpen("c")}}' }]),
  },
);

class Backend extends SandboxBackend {
  constructor(c) {
    super({ platform: "windows", ...(c.displays ? { displays: c.displays } : {}) });
    this.failFirst = c.failFirst;
    this.failed = 0;
    this.pixels = structuredClone(c.pixels ?? {});
    this.sceneHashes = structuredClone(c.sceneHashes ?? {});
    this.probes = [];
    this.images = structuredClone(c.images ?? {});
    this.windows = c.windows && structuredClone(c.windows);
    this.finds = [];
  }
  windowIs(q, active) {
    if (!this.windows) return undefined;
    const seq = this.windows[`${active ? "active" : "open"}:${q}`];
    return seq ? (seq.length > 1 ? seq.shift() : seq[0]) : false;
  }
  async perform(action, signal) {
    if (this.failFirst && action.type === this.failFirst.type && this.failed < this.failFirst.count) {
      this.failed++;
      throw Object.assign(new Error("target not found"), { category: "target" });
    }
    const next = (seq, fallback) => (seq ? (seq.length > 1 ? seq.shift() : seq[0]) : fallback);
    if (action.type === "findImage" && this.images[action.ref]) {
      const r = action.region;
      this.finds.push([action.ref, action.confidence, action.timeoutMs, r ? [r.x, r.y, r.w, r.h] : null]);
      return next(this.images[action.ref], null);
    }
    if (action.type === "pixel") {
      this.probes.push([action.x, action.y]);
      return next(this.pixels[`${action.x},${action.y}`], "#000000");
    }
    if (action.type === "sceneHash") {
      const r = action.region;
      this.probes.push([r.x, r.y, r.w, r.h]);
      return next(this.sceneHashes[`${r.x},${r.y},${r.w},${r.h}`], "0000000000000000");
    }
    return super.perform(action, signal);
  }
}

const out = [];
for (const c of cases) {
  const parsed = parseFlow(c.flow);
  if (!parsed.ok) throw new Error(`${c.name}: ${JSON.stringify(parsed.issues)}`);
  const backend = new Backend(c);
  const library = (c.library ?? []).map((f) => parseFlow(f).flow);
  const events = [];
  const random = c.random ?? 0;
  const run = new FlowRun(parsed.flow, backend, {
    clock: createVirtualClock(1_000_000),
    skipCountdown: true,
    inputs: c.inputs,
    random: () => random,
    confirmRisk: async () => true,
    resolveFlow: (id) => library.find((f) => f.id === id),
    secret: (n) => c.secrets?.[n],
    onEvent: (e) => events.push(e),
  });
  const r = await run.start();
  const expect = {
    status: r.status,
    error: r.error ? { category: r.error.category, stepId: r.error.stepId ?? null, message: r.error.message } : null,
    durationMs: r.durationMs,
    actions: r.actions,
    iterations: r.iterations,
    steps: r.steps,
    retryDelays: events.filter((e) => e.type === "retry").map((e) => e.delayMs),
    timeouts: events.filter((e) => e.type === "timeout").map((e) => e.stepId),
    logs: events.filter((e) => e.type === "log").map((e) => e.message),
    targets: backend.effects
      .filter((e) => e.action.type === "click" || e.action.type === "drag")
      .flatMap((e) => (e.action.type === "drag" ? [e.action.from, e.action.to] : [e.action.target]))
      .map((t) => (t.kind === "region" ? [t.x, t.y, t.w, t.h] : [t.x, t.y])),
    typed: backend.typed,
  };
  const multi = c.displays !== undefined;
  if (multi) Object.assign(expect, { vars: r.vars, probes: backend.probes });
  if (c.inputs || c.images) expect.vars = r.vars;
  if (c.images) expect.finds = backend.finds;
  // Moves and scrolls count here too: these cases are about where every kind of step acts.
  const everywhere = /^(calc|near)-/.test(c.name);
  if (everywhere) expect.points = backend.effects.flatMap((e) => e.points ?? []).map((p) => [p.x, p.y]);
  out.push({
    name: c.name,
    random,
    failFirst: c.failFirst ?? null,
    secrets: c.secrets ?? {},
    ...(multi ? { displays: c.displays, pixels: c.pixels ?? {}, sceneHashes: c.sceneHashes ?? {} } : {}),
    ...(c.inputs ? { inputs: c.inputs } : {}),
    ...(c.images ? { images: c.images } : {}),
    ...(c.windows ? { windows: c.windows } : {}),
    ...(c.library ? { library: c.library } : {}),
    flow: c.flow,
    expect,
  });
}
const dir = new URL("../fixtures/engine/", import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL("conformance.json", dir), JSON.stringify(out, null, 2) + "\n");
console.log(`wrote ${out.length} conformance cases`);

/* ---------------------------------------------------------- local-network risk */

// Every engine's isLocalNetworkUrl must give the same answer (risk.localNetwork needs confirmation).
const urls = [
  "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://10.1.2.3/", "http://172.16.0.1/", "http://172.32.0.1/",
  "http://192.168.0.1/admin", "http://169.254.169.254/latest/meta-data", "http://8.8.8.8/", "http://3627734534/",
  "http://[::1]/", "http://[fe80::1]/", "http://[fd12:3456::1]/", "http://[::ffff:192.168.1.1]/", "http://[2001:db8::1]/",
  "http://localhost:8080/x", "http://a.localhost/", "http://LOCALHOST./", "https://localhost.example.com/",
  "http://printer.local/", "http://printer.local./", "http://router.home.arpa/", "http://home.arpa/", "http://nas.lan:5000/",
  "http://metadata.google.internal/computeMetadata/v1/", "http://LAN/", "http://example.local.com/", "http://notlan/x",
  "http://router/", "http://nas:8080/", "http://NAS/", "http://router./", "http://router../", "http://my_box/", "http://0x7g/", "http://☃/", "http://हिन्दी/",
  "http://%72outer/", "http://ＲＯＵＴＥＲ．ＬＡＮ/", "http://a\u3002lan/",
  "http://example.com/", "https://api.example.co.kr/v1", "http://{{host}}/", "http://{{host}}.local/", "ftp://nas/", "ws://router:81/",
  "foo://router/", "mailto:root@localhost", "file://nas/share", "not a url", "http://[::1",
  "http://10.0.0.1:99999/", "http://router:x/", "http://nas:/", "http://nas:65535/", "http://nas:65536/",
];
writeFileSync(new URL("local-network.json", dir), JSON.stringify(urls.map((url) => ({ url, local: isLocalNetworkUrl(url) })), null, 2) + "\n");
console.log(`wrote ${urls.length} local-network URLs`);

/* --------------------------------------------------------------- dHash images */

const img = (name, w, h, f) => {
  const rgb = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgb.push(...f(x, y).map((v) => Math.max(0, Math.min(255, Math.floor(v)))));
  return { name, w, h, rgb: Buffer.from(rgb).toString("hex") };
};
const noise = (seed) => {
  const r = mulberry32(seed);
  return () => [r() * 256, r() * 256, r() * 256];
};
const images = [
  img("gradient-16x12", 16, 12, (x, y) => [255 - x * 15, y * 20, (x * y * 5) % 256]),
  img("tiny-7x5", 7, 5, (x, y) => [(x * 37 + y * 11) % 256, (x * x * 9) % 256, y * 50]),
  img("exact-9x8", 9, 8, (x, y) => [(x * 29 + y * 7) % 256, ((x + 1) * (y + 3) * 13) % 256, 128]),
  img("checker-40x30", 40, 30, (x, y) => ((Math.floor(x / 5) + Math.floor(y / 5)) % 2 ? [230, 230, 230] : [20, 30, 40])),
  img("noise-33x21", 33, 21, noise(2026)),
  img("noise-33x21-b", 33, 21, noise(2027)),
  img("strip-100x3", 100, 3, (x) => [x * 2.5, 255 - x * 2.5, (x * 7) % 256]),
  img("dot-1x1", 1, 1, () => [12, 200, 99]),
  img("flat-20x20", 20, 20, () => [77, 77, 77]),
];
for (const im of images) im.hash = dhash(Buffer.from(im.rgb, "hex"), im.w, im.h, 3);
const pairs = [];
for (let i = 0; i < images.length; i++) for (let j = i + 1; j < images.length; j++) pairs.push({ a: images[i].name, b: images[j].name, similarity: hashSimilarity(images[i].hash, images[j].hash) });
writeFileSync(new URL("dhash.json", dir), JSON.stringify({ images, pairs }, null, 2) + "\n");
console.log(`wrote ${images.length} dHash images`);
