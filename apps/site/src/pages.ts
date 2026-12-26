import { BUSINESS_PRICES, LOCALES, TEMPLATES, analyzeRisk, formatPrice, preferredProvider, PROVIDER_CURRENCY, type Template, type TemplateCategory } from "@autoflow/core";
import type { Content, Section } from "../content/types.js";
import { LINKS, pagePath, type PageId } from "./config.js";
import { CHANGELOG } from "../content/changelog.js";
import { brand, icon, mark } from "./icons.js";
import { shareBar, type Ctx } from "./layout.js";
import { crumbsFor } from "./seo.js";
import { usageCopy } from "./usage.js";
import { esc, html, md, brk } from "./util.js";
import { readFileSync } from "node:fs";
import { appTemplate, appText } from "./app-text.js";
import { afterCopy } from "./after.js";

export interface PageOut {
  title: string;
  description: string;
  /** Headline used on the Open Graph image. */
  og: { kicker: string; headline: string; sub: string };
  main: string;
}

const IMG: Record<string, [number, number]> = {
  "hero-universe": [1536, 1024],
  keyforge: [1200, 800],
  "practice-canvas": [1200, 800],
  "safety-shield": [1024, 1024],
  "android-automation": [1024, 1024],
};
/**
 * Smaller copies made at build time (`copyPublic`) for phones: `<name>-<width>.webp`.
 *
 * The hero art covers an 860 px tall band (`object-fit: cover`), so a phone would always pick the
 * full 1536 px file through `srcset` (~160 KB for a faded, masked backdrop). The phone copy is
 * chosen with a media query instead (~30 KB), whatever the screen density.
 */
export const IMG_VARIANTS: Record<string, { width: number; media: string }> = {
  "hero-universe": { width: 768, media: "(max-width: 600px)" },
};

/** Decorative illustrations: empty alt, explicit size, lazy unless above the fold. */
function img(name: string, eager = false, sizes = "(max-width: 880px) 100vw, 560px") {
  const [w, h] = IMG[name]!;
  const v = IMG_VARIANTS[name];
  const tag = `<img src="/img/${name}.webp" width="${w}" height="${h}" alt="" sizes="${sizes}" ${eager ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async">`;
  return v ? `<picture><source media="${v.media}" srcset="/img/${name}-${v.width}.webp" type="image/webp">${tag}</picture>` : tag;
}

/** Direct downloads stay in the same tab (a new tab would be left blank once the file starts). */
const dlLink = (href: string, inner: string, cls: string, os: string) => `<a class="${cls}" href="${href}" data-os="${os}">${inner}</a>`;

const ext = (t: Content, href: string, inner: string, cls: string) =>
  `<a class="${cls}" href="${href}" rel="noopener noreferrer" target="_blank">${inner}<span class="sr-only"> ${esc(t.a11y.newTab)}</span></a>`;

/** Official Google Play badge (localized artwork from play.google.com/badges) linking to the store listing. */
export function playBadge(ctx: Ctx, cls = "play-badge") {
  return `<a class="${cls}" href="${LINKS.play}" rel="noopener noreferrer" target="_blank"><img src="/play-badge-${ctx.lang}.png" alt="${esc(ctx.t.cta.play)}" width="162" height="63" loading="lazy" decoding="async"><span class="sr-only"> ${esc(ctx.t.a11y.newTab)}</span></a>`;
}

/** "Personal edition · For individual users · Work use? Business license" under every download button row. */
export function editionLine(ctx: Ctx) {
  const { t, lang } = ctx;
  return `<p class="edition"><span class="edition-badge">${icon("check", 13)}${esc(t.edition.badge)}</span><span class="edition-note">${esc(t.edition.note)}</span><a href="${pagePath(lang, "pricing")}">${esc(t.edition.business)}</a></p>`;
}

export function ctaRow(ctx: Ctx, withWeb = true) {
  const { t } = ctx;
  return html`<div class="cta-row">
${withWeb ? `<a class="btn btn-primary" href="${LINKS.app}" data-apple hidden>${icon("browser", 18)}<span>${esc(t.cta.web)}</span></a>` : ""}
${dlLink(LINKS.windows, `${brand("windows", 18)}<span>${esc(t.cta.windows)}</span>`, "btn btn-primary", "windows")}
${dlLink(LINKS.android, `${brand("android", 18)}<span>${esc(t.cta.android)}</span>`, "btn btn-secondary", "android")}
</div>
${withWeb ? `<p class="apple-note" data-apple hidden>${esc(t.cta.apple)}</p>` : ""}
${editionLine(ctx)}
${withWeb ? `<div class="hero-sub"><a class="text-link" href="${LINKS.app}">${esc(t.cta.webLong)}${icon("arrow", 16)}</a><span>${esc(t.cta.note)}</span></div>` : ""}
<div class="play-band">${playBadge(ctx)}<span class="play-band-text">${esc(t.cta.playBanner)}</span></div>`;
}

function crumbs(ctx: Ctx, page: PageId) {
  const c = crumbsFor(ctx, page);
  return html`<nav class="crumbs" aria-label="${esc(ctx.t.a11y.breadcrumb)}"><ol>${c.map((x, i) =>
    i === c.length - 1 ? `<li><span aria-current="page">${esc(x.name)}</span></li>` : `<li><a href="${x.path}">${esc(x.name)}</a></li>`,
  )}</ol></nav>`;
}

/** Short-script locales keep section headings on one line on desktop; longer languages wrap. */
const oneLine = (ctx: Ctx) => (["ko", "ja", "zh-CN", "zh-TW", "en"].includes(ctx.lang) ? " nowrap-pc" : "");

function pageHero(ctx: Ctx, page: PageId, h1: string, lead: string, extra = "") {
  return html`<section class="page-hero"><div class="wrap">
${crumbs(ctx, page)}
<h1>${esc(h1)}</h1>
<p class="lead${page === "pricing" || page === "faq" ? oneLine(ctx) : ""}">${md(lead)}</p>
${extra}
</div></section>`;
}

const ticks = (items: string[]) => `<ul class="ticks">${items.map((i) => `<li>${icon("check", 18)}<span>${md(i)}</span></li>`).join("")}</ul>`;
const steps = (items: string[]) => `<ol class="seo-steps">${items.map((x) => `<li><span>${md(x)}</span></li>`).join("")}</ol>`;
const list = (items: string[], ok = true) => `<ul class="list${ok ? "" : " no"}">${items.map((i) => `<li>${icon(ok ? "check" : "x", 18)}<span>${md(i)}</span></li>`).join("")}</ul>`;
const cards = (items: { icon: string; h3: string; p: string }[]) =>
  `<div class="grid">${items.map((f) => `<article class="card"><span class="tile">${icon(f.icon, 20)}</span><h3>${esc(f.h3)}</h3><p>${md(f.p)}</p></article>`).join("")}</div>`;

function shareSection(ctx: Ctx, title: string) {
  return `<section class="section-tight"><div class="wrap"><div class="share-wrap">${shareBar(ctx, title)}</div></div></section>`;
}

/* ------------------------------------------------------------------ product mock */
export function editorMock(t: Content): string {
  const m = t.mock;
  const pal: [string, string][] = [
    ["cursor", m.click],
    ["text", m.type],
    ["keyboard", m.key],
    ["clock", m.wait],
    ["branch", m.ifElse],
    ["repeat", m.loop],
    ["image", m.findImage],
    ["bell", m.notify],
  ];
  return html`<div class="mock" role="img" aria-label="${esc(t.a11y.mock)}"><div aria-hidden="true">
<div class="mock-bar">
<div class="mock-file">${mark(20, "mk")}<span>${esc(m.file)}</span></div>
<div class="mock-run"><span class="mock-btn run">${icon("play", 14)}<span>${esc(m.run)}</span></span><span class="mock-btn">${icon("pause", 14)}<span>${esc(m.pause)}</span></span><span class="mock-btn halt">${icon("stop", 14)}<span>${esc(m.halt)}</span></span></div>
<div class="mock-status"><span class="chip ok"><span class="dot"></span>${esc(m.pulse)}</span><span class="chip">${icon("shield", 13)}${esc(m.risk)} · 8</span></div>
</div>
<div class="mock-body">
<div class="mock-palette"><div class="mock-h">${esc(m.palette)}</div><ul>${pal.map(([i, l]) => `<li>${icon(i, 16)}${esc(l)}</li>`)}</ul></div>
<div class="mock-canvas">
<div class="node trigger"><span class="tile">${icon("bolt", 16)}</span><div><b>${esc(m.trigger)}</b></div><span class="kbd"><span>Ctrl</span><span>Alt</span><span>S</span></span></div>
<div class="wire"><span class="plus">${icon("plus", 12)}</span></div>
<div class="group"><div class="group-h">${icon("repeat", 16)}${esc(m.loopTitle)}</div>
<div class="node"><span class="tile">${icon("cursor", 16)}</span><div><b>${esc(m.clickTitle)}</b><small>${esc(m.clickDetail)}</small></div></div>
<span class="pill">${icon("clock", 13)}${esc(m.waitPill)}</span>
</div>
<div class="wire"><span class="plus">${icon("plus", 12)}</span></div>
<div class="node"><span class="tile">${icon("bell", 16)}</span><div><b>${esc(m.notifyTitle)}</b><small>${esc(m.notifyDetail)}</small></div></div>
</div>
<div class="mock-side">
<div class="mock-h">${esc(m.canvas)}</div>
<div class="screen"><span class="target"></span><span class="pointer">${icon("cursor", 22)}</span></div>
<p class="side-note">${esc(m.canvasNote)}</p>
<ul class="log"><li><time>00.000</time><span>trigger · hotkey</span></li><li><time>00.004</time><span>loop 1/100</span></li><li><time>00.006</time><span class="ok">click ✓ 960,540</span></li><li><time>00.256</time><span>wait 250ms ✓</span></li><li><time>00.258</time><span>loop 2/100</span></li></ul>
</div>
</div>
</div></div>`;
}

function easyMini(t: Content) {
  const m = t.mock;
  return html`<div class="mini" aria-hidden="true">
<div class="node trigger"><span class="tile">${icon("bolt", 16)}</span><div><b>${esc(m.trigger)}</b></div><span class="kbd"><span>Ctrl</span><span>Alt</span><span>S</span></span></div>
<div class="group"><div class="group-h">${icon("repeat", 16)}${esc(m.loopTitle)}</div>
<div class="node"><span class="tile">${icon("cursor", 16)}</span><div><b>${esc(m.clickTitle)}</b><small>${esc(m.clickDetail)}</small></div></div>
<span class="pill">${icon("clock", 13)}${esc(m.waitPill)}</span></div>
<div class="node"><span class="tile">${icon("bell", 16)}</span><div><b>${esc(m.notifyTitle)}</b><small>${esc(m.notifyDetail)}</small></div></div>
</div>`;
}

function atlasMini(lang: Ctx["lang"]) {
  const pick = ["auto-clicker", "scroll-reader", "android-swipe-feed", "countdown-timer"].map((id) => TEMPLATES.find((x) => x.id === id)!);
  return html`<div class="mini" aria-hidden="true">${pick.map((tpl) => {
    const tr = appTemplate(lang, tpl.id);
    const risk = analyzeRisk(tpl.flow).level;
    return `<div class="mini-tpl"><span class="sw ${swClass(tpl.flow.color ?? "#7C5CFF")}">${icon(tplIcon(tpl), 18)}</span><div><b>${esc(tr.n)}</b><small>${esc(appText(lang, `atlas.cat.${tpl.category}`))}</small></div><span class="chip ok">${esc(appText(lang, `safety.${risk}`))}</span></div>`;
  })}</div>`;
}

function copilotMini(t: Content) {
  const c = t.copilot;
  return html`<div class="mini" aria-hidden="true">
<div class="bubble">${esc(c.prompt)}</div>
<div class="draft"><div class="draft-h">${icon("spark", 16)}${esc(c.title)}<span class="chip ok">${esc(c.badge)}</span></div>
<ol><li>${esc(c.s1)}</li><li>${esc(c.s2)}</li><li>${esc(c.s3)}</li><li>${esc(c.s4)}</li></ol>
<span class="mock-btn run">${icon("check", 14)}${esc(c.action)}</span></div>
</div>`;
}

/** Swatches need the template colour; inline styles are forbidden by our CSP, so map to classes. */
const swClass = (color: string) => `sw-${color.replace("#", "").toLowerCase()}`;
export function swatchCss(): string {
  const colors = new Set(TEMPLATES.map((x) => x.flow.color ?? "#7C5CFF"));
  return [...colors].map((c) => `.${swClass(c)}{background:${c}}`).join("");
}
function tplIcon(tpl: Template): string {
  const map: Record<string, string> = { cursor: "cursor", target: "cursor", keyboard: "keyboard", pen: "text", table: "ledger", eye: "clock", timer: "clock", scroll: "repeat" };
  const byCat: Record<TemplateCategory, string> = { clicking: "cursor", keyboard: "keyboard", office: "text", accessibility: "tap", testing: "retry", mobile: "phone", developer: "code", wellbeing: "clock", gaming: "play" };
  return map[tpl.flow.icon ?? ""] ?? byCat[tpl.category];
}

/** Stable anchor for a release on the changelog page (dots are not valid in a bare #id selector). */
const releaseId = (v: string) => `v${v.replace(/\./g, "-")}`;

/** One of the two core pillars on the home page: what it is, three proofs and where to read more. */
function pillar(p: { tag: string; h3: string; p: string; bullets: string[]; link: string; badge?: string }, ic: string, visual: string, href: string, glow = false) {
  return html`<article class="pillar card${glow ? " card-glow" : ""}">
<div class="pillar-head"><span class="tile">${icon(ic, 20)}</span><span class="kicker">${esc(p.tag)}</span>${p.badge ? `<span class="pill-new">${esc(p.badge)}</span>` : ""}</div>
<h3 class="pillar-title">${esc(p.h3)}</h3><p>${md(p.p)}</p>
${visual}
${ticks(p.bullets)}
<a class="text-link" href="${href}">${esc(p.link)}${icon("arrow", 16)}</a>
</article>`;
}

/** A right-button stroke drawn ↓ then →, ending in the label the Windows trail overlay shows. */
function gestureMini(d: { app: string; label: string; click: string }) {
  return html`<div class="frame ui pillar-visual gesture-demo" aria-hidden="true">
<div class="gd-window"><div class="gd-bar"><span></span><span></span><span></span><b>${esc(d.app)}</b></div>
<div class="gd-body"><svg class="gd-svg" viewBox="0 0 320 170" preserveAspectRatio="xMidYMid meet"><path class="gd-trail" d="M70 28 L70 128 L250 128"/><circle class="gd-start" cx="70" cy="28" r="6"/><path class="gd-head" d="M240 118 L252 128 L240 138"/></svg>
<span class="gd-label"><span class="gd-arrows">↓→</span>${esc(d.label)}</span>
<span class="gd-mouse"><svg viewBox="0 0 24 34" width="22" height="31"><rect x="1.5" y="1.5" width="21" height="31" rx="10.5"/><path d="M12 1.5v11M1.5 12.5h21"/><path class="gd-rb" d="M12 1.5h0a10.5 10.5 0 0 1 10.5 10.5v.5H12z"/></svg></span>
<small class="gd-click">${esc(d.click)}</small></div></div>
</div>`;
}

/* ------------------------------------------------------------------ pages */
function home(ctx: Ctx): PageOut {
  const { t, lang } = ctx;
  const h = t.home;
  const latest = CHANGELOG[0]!;
  const visuals: Record<string, string> = {
    modes: `<div class="frame ui">${easyMini(t)}</div>`,
    canvas: `<div class="frame">${img("practice-canvas")}</div>`,
    keyforge: `<div class="frame">${img("keyforge")}</div>`,
    atlas: `<div class="frame ui">${atlasMini(lang)}</div>`,
    android: `<div class="frame square">${img("android-automation")}</div>`,
    copilot: `<div class="frame ui">${copilotMini(t)}</div>`,
    safety: `<div class="frame square">${img("safety-shield")}</div>`,
  };
  const more: Record<string, [string, string]> = {
    modes: [pagePath(lang, "features"), t.cta.learnMore],
    canvas: [LINKS.app, t.labels.tryCanvas],
    keyforge: [pagePath(lang, "keyforge"), t.nav.keyforge],
    atlas: [pagePath(lang, "atlas"), t.nav.atlas],
    android: [pagePath(lang, "android"), t.nav.android],
    copilot: [pagePath(lang, "features"), t.cta.learnMore],
    safety: [pagePath(lang, "safety"), t.nav.safety],
  };
  const uniIcon: Record<string, string> = { flow: "flow", pulse: "pulse", halt: "stop", keyforge: "key", atlas: "map", ledger: "ledger", canvas: "canvas", copilot: "spark", fleet: "devices", guardrails: "shield" };
  const main = html`
<section class="hero">
<div class="hero-art">${img("hero-universe", true, "100vw")}</div>
<div class="wrap">
<a class="eyebrow" href="${pagePath(lang, "changelog")}#${releaseId(latest.version)}"><b>${esc(h.newTag)}</b><span>${esc(h.eyebrow)}</span>${icon("arrow", 14)}</a>
<h1 class="display"><span class="line">${esc(h.h1a)}</span><span class="line grad">${esc(h.h1b)}</span></h1>
<p class="hero-slogan">${esc(h.slogan)}</p>
<p class="lead">${brk(h.lead)}</p>
<p class="hero-inputs"><span class="hi-chip">${icon("cursor", 16)}${esc(h.inputs.mouse)}</span><span class="hi-plus" aria-hidden="true">+</span><span class="hi-chip">${icon("keyboard", 16)}${esc(h.inputs.keyboard)}</span><span class="hi-both">${icon("check", 14)}${esc(h.inputs.both)}</span></p>
${ctaRow(ctx)}
<div class="hero-visual">${editorMock(t)}</div>
</div>
</section>
<section class="section-tight" id="pillars"><div class="wrap">
<div class="section-head"><span class="kicker">${esc(h.pillars.kicker)}</span><h2 class="h2${oneLine(ctx)}">${esc(h.pillars.h2)}</h2><p class="lead${h.pillars.lead.includes("\n") ? oneLine(ctx) : ""}">${brk(h.pillars.lead)}</p></div>
<div class="pillars">
${pillar(h.pillars.flows, "flow", `<div class="frame ui pillar-visual">${easyMini(t)}</div>`, pagePath(lang, "features"))}
${pillar(h.pillars.gestures, "cursor", gestureMini(h.pillars.gestures.demo), pagePath(lang, "windows"), true)}
</div>
<div class="gesture-steps"><h3 class="h3">${esc(h.pillars.steps.h3)}</h3><ol>${h.pillars.steps.items.map((s, i) => `<li><b aria-hidden="true">${i + 1}</b><span>${esc(s)}</span></li>`)}</ol></div>
</div></section>
<section class="section-tight" id="screens"><div class="wrap">
<div class="section-head"><span class="kicker">${esc(h.shots.kicker)}</span><h2 class="h2${oneLine(ctx)}">${esc(h.shots.h2)}</h2><p class="lead">${esc(h.shots.lead)}</p></div>
<div class="shots">
<img class="shot-pc" src="/img/app/${lang}-pc.webp" width="1600" height="1000" alt="${esc(h.shots.pc)}" loading="lazy" decoding="async">
<img class="shot-phone" src="/img/app/${lang}-phone.webp" width="640" height="1313" alt="${esc(h.shots.phone)}" loading="lazy" decoding="async">
</div>
</div></section>
<section class="wrap" aria-label="${esc(t.nav.changelog)}"><a class="news" href="${pagePath(lang, "changelog")}#${releaseId(latest.version)}"><span class="news-tag">${icon("bell", 16)}${esc(t.nav.changelog)}</span><b class="news-ver">v${esc(latest.version)}</b><time datetime="${latest.date}">${esc(latest.date)}</time><span class="news-text">${esc(h.news)}</span>${icon("arrow", 16)}</a></section>
<section class="wrap" aria-label="AutoFlow"><div class="stats">${h.stats.map((s) => `<div class="stat"><b>${esc(s.v)}</b><span>${esc(s.l)}</span></div>`)}</div></section>
<section class="section"><div class="wrap rows">
${h.rows.map(
  (r) => html`<article class="row" id="${r.id}">
<div class="row-copy"><span class="kicker">${esc(r.kicker)}</span><h2 class="h2">${esc(r.h2)}</h2><p>${md(r.p)}</p>${ticks(r.bullets)}<a class="text-link" href="${more[r.id]![0]}">${esc(more[r.id]![1])}${icon("arrow", 16)}</a></div>
<div class="row-visual">${visuals[r.id]}</div>
</article>`,
)}
</div></section>
<section class="section" id="universe"><div class="wrap">
<div class="section-head"><span class="kicker">${esc(h.universe.kicker)}</span><h2 class="h2${oneLine(ctx)}">${brk(h.universe.h2)}</h2><p class="lead${oneLine(ctx)}">${brk(h.universe.lead)}</p></div>
<div class="uni">${Object.entries(h.universe.items).map(
    ([k, v]) => `<div class="uni-card"><span class="tile${k === "halt" ? " halt" : ""}">${icon(uniIcon[k]!, 20)}</span><h3>${esc(v.name)}</h3><p>${esc(v.desc)}</p></div>`,
  )}</div>
</div></section>
<section class="section-tight"><div class="wrap">
<div class="section-head"><span class="kicker">${esc(h.platforms.kicker)}</span><h2 class="h2">${esc(h.platforms.h2)}</h2></div>
<div class="grid-3">
<article class="card"><span class="tile">${brand("windows", 18)}</span><h3>${esc(t.labels.platforms.windows)}</h3><p>${esc(h.platforms.windows)}</p><a class="text-link" href="${pagePath(lang, "windows")}">${esc(t.cta.learnMore)}${icon("arrow", 16)}</a></article>
<article class="card"><span class="tile">${brand("android", 18)}</span><h3>${esc(t.labels.platforms.android)}</h3><p>${esc(h.platforms.android)}</p><a class="text-link" href="${pagePath(lang, "android")}">${esc(t.cta.learnMore)}${icon("arrow", 16)}</a></article>
<article class="card"><span class="tile">${icon("browser", 20)}</span><h3>${esc(t.labels.platforms.web)}</h3><p>${esc(h.platforms.web)}</p><a class="text-link" href="${LINKS.app}">${esc(t.cta.openApp)}${icon("arrow", 16)}</a></article>
</div>
</div></section>
<section class="section"><div class="wrap"><div class="never">
<div><span class="kicker">${esc(h.never.kicker)}</span><h2 class="h2">${esc(h.never.h2)}</h2><a class="text-link" href="${pagePath(lang, "safety")}">${esc(h.never.link)}${icon("arrow", 16)}</a></div>
<ul>${h.never.items.map((i) => `<li>${icon("x", 18)}<span>${esc(i)}</span></li>`)}</ul>
</div></div></section>
<section class="section-tight"><div class="wrap"><div class="final">
<h2 class="h2">${esc(h.final.h2)}</h2><p class="lead">${esc(h.final.lead)}</p>
${ctaRow(ctx)}
</div></div></section>
${shareSection(ctx, h.seo.title)}`;
  return { title: h.seo.title, description: h.seo.description, og: { kicker: "", headline: `${h.h1a} ${h.h1b}`, sub: t.cta.note }, main };
}

function features(ctx: Ctx): PageOut {
  const { t } = ctx;
  const f = t.features;
  const main = html`${pageHero(ctx, "features", f.h1, f.lead, ctaRow(ctx))}
<section class="section-tight"><div class="wrap groups">
${f.groups.map((g) => `<div><h2 class="group-title">${esc(g.h2)}</h2>${cards(g.items)}</div>`)}
</div></section>
${shareSection(ctx, f.seo.title)}`;
  return { title: f.seo.title, description: f.seo.description, og: { kicker: t.nav.features, headline: f.h1, sub: f.lead }, main };
}

function windows(ctx: Ctx): PageOut {
  const { t } = ctx;
  const w = t.windows;
  const main = html`${pageHero(ctx, "windows", w.h1, w.lead, `<div class="cta-row">${dlLink(LINKS.windows, `${brand("windows", 18)}<span>${esc(t.cta.windows)}</span>`, "btn btn-primary", "windows")}<a class="btn btn-secondary" href="${LINKS.app}">${icon("browser", 18)}<span>${esc(t.cta.web)}</span></a></div>`)}
<section class="section-tight"><div class="wrap">
<div class="hero-visual">${editorMock(t)}</div>
<h2 class="sr-only">${esc(t.nav.features)}</h2>${cards(w.items)}
<div class="grid-2 mt-l">
<div class="card"><h2 class="h2">${esc(w.install.h2)}</h2>${steps(w.install.steps)}<p class="small muted mt-m">${md(w.install.smartscreen)}</p></div>
<div class="card"><h2 class="h2">${esc(w.req.h2)}</h2>${list(w.req.items)}<div class="note mt-l">${icon("shield", 18)}<span>${md(w.note)}</span></div></div>
</div>
</div></section>
${shareSection(ctx, w.seo.title)}`;
  return { title: w.seo.title, description: w.seo.description, og: { kicker: t.labels.platforms.windows, headline: w.h1, sub: w.lead }, main };
}

function android(ctx: Ctx): PageOut {
  const { t } = ctx;
  const a = t.android;
  const main = html`${pageHero(ctx, "android", a.h1, a.lead, `<div class="cta-row cta-row-android">${playBadge(ctx, "play-badge play-badge-lg")}${dlLink(LINKS.android, `${brand("android", 18)}<span>${esc(t.cta.android)}</span>`, "btn btn-secondary", "android")}<a class="btn btn-secondary" href="${LINKS.app}">${icon("browser", 18)}<span>${esc(t.cta.web)}</span></a></div>`)}
<section class="section-tight"><div class="wrap">
<div class="split"><div><h2 class="sr-only">${esc(t.nav.features)}</h2>${cards(a.items)}</div><div class="frame square">${img("android-automation")}</div></div>
<div class="card mt-l"><h2 class="h2">${esc(a.req.h2)}</h2>${steps(a.req.items)}</div>
<div class="card mt-l card-glow" id="accessibility"><span class="tile">${icon("shield", 20)}</span><h2 class="h2">${esc(a.access.h2)}</h2><p>${md(a.access.p)}</p>
<div class="grid-2 mt-l"><div><h3>${esc(a.access.does)}</h3>${list(a.access.doesItems)}</div><div><h3>${esc(a.access.never)}</h3>${list(a.access.neverItems, false)}</div></div></div>
</div></section>
${shareSection(ctx, a.seo.title)}`;
  return { title: a.seo.title, description: a.seo.description, og: { kicker: t.labels.platforms.android, headline: a.h1, sub: a.lead }, main };
}

function keyforge(ctx: Ctx): PageOut {
  const { t } = ctx;
  const k = t.keyforge;
  const main = html`${pageHero(ctx, "keyforge", k.h1, k.lead, ctaRow(ctx, false))}
<section class="section-tight"><div class="wrap">
<div class="frame">${img("keyforge", false, "(max-width: 1260px) 100vw, 1200px")}</div>
<div class="mt-l"><h2 class="sr-only">${esc(t.nav.features)}</h2>${cards(k.items)}</div>
</div></section>
${shareSection(ctx, k.seo.title)}`;
  return { title: k.seo.title, description: k.seo.description, og: { kicker: "Keyforge", headline: k.h1, sub: k.lead }, main };
}

function atlas(ctx: Ctx): PageOut {
  const { t, lang } = ctx;
  const a = t.atlas;
  const cats = [...new Set(TEMPLATES.map((x) => x.category))];
  const card = (tpl: Template) => {
    const tr = appTemplate(lang, tpl.id);
    const risk = analyzeRisk(tpl.flow).level;
    return html`<article class="card tpl" id="tpl-${tpl.id}">
<div class="tpl-head"><span class="sw ${swClass(tpl.flow.color ?? "#7C5CFF")}">${icon(tplIcon(tpl), 20)}</span><h3>${esc(tr.n)}</h3></div>
<p>${esc(tr.d)}</p>
<div class="badges">${tpl.platforms.map((p) => `<span class="badge">${p === "windows" ? brand("windows", 11) : p === "android" ? brand("android", 12) : icon("browser", 12)}${esc(t.labels.platforms[p])}</span>`)}<span class="badge">${esc(t.labels.difficulty[tpl.difficulty])}</span><span class="badge ${risk}">${icon("shield", 12)}${esc(appText(lang, `safety.${risk}`))}</span></div>
<a class="text-link" href="${LINKS.atlas(tpl.id)}">${esc(t.labels.openInApp)}${icon("arrow", 16)}</a>
</article>`;
  };
  const nav = `<nav class="cat-nav" aria-label="${esc(t.nav.atlas)}">${cats.map((c) => `<a href="#${c}">${esc(appText(lang, `atlas.cat.${c}`))}<span>${TEMPLATES.filter((x) => x.category === c).length}</span></a>`).join("")}</nav>`;
  const main = html`${pageHero(ctx, "atlas", a.h1, a.lead, `<p class="muted mt-l">${TEMPLATES.length} ${esc(a.count)} · ${esc(a.verified)} ${TEMPLATES[0]!.verifiedAt.slice(0, 10)}</p>${nav}`)}
<section class="section-tight"><div class="wrap groups">
${cats.map((c) => `<div class="cat" id="${c}"><h2 class="group-title">${esc(appText(lang, `atlas.cat.${c}`))}</h2><div class="grid">${TEMPLATES.filter((x) => x.category === c).map(card).join("")}</div></div>`)}
<div class="note">${icon("shield", 18)}<span>${md(a.community)}</span></div>
</div></section>
${shareSection(ctx, a.seo.title)}`;
  return { title: a.seo.title, description: a.seo.description, og: { kicker: "Atlas", headline: a.h1, sub: a.lead }, main };
}

function safety(ctx: Ctx): PageOut {
  const { t } = ctx;
  const s = t.safety;
  const ic: Record<string, string> = { guardrails: "shield", score: "gauge", halt: "stop", privacy: "cloud" };
  const main = html`${pageHero(ctx, "safety", s.h1, s.lead)}
<section class="section-tight"><div class="wrap">
<div class="grid-2">${s.sections.map(
    (x) => `<article class="card" id="${x.id}"><span class="tile${x.id === "halt" ? " halt" : ""}">${icon(ic[x.id] ?? "shield", 20)}</span><h2 class="h2">${esc(x.h2)}</h2><p>${md(x.p)}</p>${x.items.length ? list(x.items) : ""}</article>`,
  )}</div>
<div class="split mt-l"><div class="frame square">${img("safety-shield")}</div>
<div><h2 class="h2">${esc(s.neverH2)}</h2>${list(s.never, false)}<div class="note mt-l">${icon("alert", 18)}<span>${md(s.responsible)}</span></div></div></div>
</div></section>`;
  return { title: s.seo.title, description: s.seo.description, og: { kicker: t.nav.safety, headline: s.h1, sub: s.lead }, main };
}

function download(ctx: Ctx): PageOut {
  const { t } = ctx;
  const d = t.download;
  const u = usageCopy(ctx.lang);
  const main = html`${pageHero(ctx, "download", d.h1, d.lead, editionLine(ctx))}
<section class="section-tight" id="downloads"><div class="wrap">
<div class="grid-3">
<article class="card feature card-glow"><span class="tile">${brand("windows", 18)}</span><h2 class="h2">${esc(d.windows.h2)}</h2><p>${esc(d.windows.p)}</p><p class="muted">${esc(d.windows.meta)}<span class="dl-ver" data-version hidden> · ${esc(d.latest)} <b></b></span></p><div class="cta-row">${dlLink(LINKS.windows, `${icon("download", 18)}<span>${esc(t.cta.windows)}</span>`, "btn btn-primary", "windows")}</div></article>
<article class="card feature"><span class="tile">${brand("android", 18)}</span><h2 class="h2">${esc(d.android.h2)}</h2><p>${esc(d.android.p)}</p><p class="muted">${esc(d.android.meta)}</p><div class="cta-row cta-row-android">${playBadge(ctx)}${dlLink(LINKS.android, `${brand("android", 18)}<span>${esc(t.cta.android)}</span>`, "btn btn-secondary", "android")}</div></article>
<article class="card feature"><span class="tile">${icon("browser", 20)}</span><h2 class="h2">${esc(d.web.h2)}</h2><p>${esc(d.web.p)}</p><p class="muted">${esc(d.web.meta)}</p><p class="apple-note" data-apple hidden>${esc(t.cta.apple)}</p><div class="cta-row"><a class="btn btn-secondary" href="${LINKS.app}" data-os="web">${icon("arrow", 18)}<span>${esc(t.cta.web)}</span></a></div></article>
</div>
<div class="note mt-l">${icon("shield", 18)}<span>${md(d.verify)} <a href="${pagePath(ctx.lang, "changelog")}">${esc(d.releases)}</a></span></div>
</div></section>
<section class="section-tight usage"><div class="wrap">
<h2 class="h2">${esc(u.q)}</h2>
<p class="lead">${esc(u.lead)}</p>
<div class="usage-grid">
<a class="card usage-card" href="#downloads"><span class="tile">${icon("devices", 20)}</span><div class="usage-copy"><b>${esc(u.personal.title)}</b><p>${esc(u.personal.desc)}</p></div></a>
<a class="card usage-card" href="${LINKS.app}#/business"><span class="tile">${icon("layers", 20)}</span><div class="usage-copy"><b>${esc(u.business.title)}</b><p>${esc(u.business.desc)}</p></div></a>
</div>
</div></section>
${shareSection(ctx, d.seo.title)}`;
  return { title: d.seo.title, description: d.seo.description, og: { kicker: t.nav.download, headline: d.h1, sub: d.lead }, main };
}

function pricing(ctx: Ctx): PageOut {
  const { t } = ctx;
  const p = t.pricing;
  // Business prices come from @autoflow/core (plans.ts), the same source the app and API use. The
  // currency follows the payment provider fixed per language: Korean → PortOne (KRW), others → PayPal (USD).
  const currency = PROVIDER_CURRENCY[preferredProvider(ctx.lang)];
  const price = (period: "month" | "year") => formatPrice(BUSINESS_PRICES[period][currency], currency, ctx.lang);
  const business = p.sync.business.replace("{month}", price("month")).replace("{year}", price("year"));
  const main = html`${pageHero(ctx, "pricing", p.h1, p.lead)}
<section class="section-tight"><div class="wrap">
<div class="plans">
<article class="card plan card-glow"><h2>${esc(p.free.name)}</h2><div class="price"><b>${esc(p.free.price)}</b><span>${esc(p.free.period)}</span></div><p>${esc(p.free.desc)}</p>${list(p.free.items)}${ctaRow(ctx)}</article>
<article class="card plan" id="business"><h2>${esc(p.sync.name)}</h2><div class="price"><b>${esc(price("month"))}</b><span>${esc(p.sync.period)}</span></div><p>${esc(p.sync.desc)}</p>${list(p.sync.items)}<p class="policy"><strong>${esc(p.sync.policy)}</strong></p><p class="muted">${esc(business)}</p><div class="cta-row"><a class="btn btn-secondary" href="${LINKS.app}#/business">${icon("arrow", 18)}<span>${esc(p.sync.cta)}</span></a></div><div class="note">${icon("alert", 18)}<span>${md(p.sync.note)}</span></div></article>
</div>
<h2 class="h2 mt-l">${esc(p.promises.h2)}</h2>
<div class="grid mt-l">${p.promises.items.map((x) => `<article class="card"><span class="tile">${icon("check", 20)}</span><h3>${esc(x.h3)}</h3><p>${esc(x.p)}</p></article>`)}</div>
</div></section>`;
  return { title: p.seo.title, description: p.seo.description, og: { kicker: t.nav.pricing, headline: p.h1, sub: p.lead }, main };
}

function faq(ctx: Ctx): PageOut {
  const { t } = ctx;
  const f = t.faq;
  const main = html`${pageHero(ctx, "faq", f.h1, f.lead)}
<section class="section-tight"><div class="wrap"><div class="faq">
${f.items.map((x, i) => `<details${i === 0 ? " open" : ""}><summary>${esc(x.q)}${icon("chevron", 18)}</summary><div class="answer"><p>${md(x.a)}</p></div></details>`)}
</div></div></section>`;
  return { title: f.seo.title, description: f.seo.description, og: { kicker: "FAQ", headline: f.h1, sub: f.lead.replace("{email}", LINKS.email) }, main };
}

function block(b: string | string[]) {
  return Array.isArray(b) ? `<ul>${b.map((li) => `<li>${md(li)}</li>`).join("")}</ul>` : `<p>${md(b)}</p>`;
}
function legal(ctx: Ctx, page: "privacy" | "terms"): PageOut {
  const { t, lang } = ctx;
  const doc = t[page];
  const secs = Object.entries(doc.sections) as [string, Section][];
  const other: PageId = page === "privacy" ? "terms" : "privacy";
  const main = html`<section class="page-hero"><div class="wrap">${crumbs(ctx, page)}<h1>${esc(doc.h1)}</h1></div></section>
<div class="wrap legal">
<nav class="toc" aria-labelledby="toc-h"><h2 id="toc-h">${esc(t.legalUi.contents)}</h2><ol>${secs.map(([k, s]) => `<li><a href="#${k}">${esc(s.h)}</a></li>`)}</ol></nav>
<article class="prose">
<p class="meta">${esc(t.legalUi.effective)} · ${esc(t.legalUi.updated)}</p>
<p class="intro">${md(doc.intro)}</p>
${secs.map(([k, s]) => `<section id="${k}" aria-labelledby="${k}-h"><h2 id="${k}-h">${esc(s.h)}</h2>${s.b.map(block).join("")}</section>`)}
<div class="legal-foot"><span class="muted">${esc(t.legalUi.other)}:</span><a href="${pagePath(lang, other)}">${esc(t.nav[other])}</a><a href="mailto:${LINKS.email}">${LINKS.email}</a></div>
</article>
</div>`;
  return { title: doc.seo.title, description: doc.seo.description, og: { kicker: t.footer.legal, headline: doc.h1, sub: t.legalUi.effective }, main };
}

const NOTES = JSON.parse(readFileSync(new URL("../content/notes.json", import.meta.url), "utf8")) as Record<string, Record<string, string[]> | undefined>;
const notes = (version: string, lang: string): string[] | undefined => (lang === "en" ? undefined : NOTES[version]?.[lang]);

function changelog(ctx: Ctx): PageOut {
  const { t, lang } = ctx;
  const c = t.changelog;
  // The complete notes are English in every locale: mark them so screen readers and translators switch language.
  // Above them stands the short version in the reader's own language (store/whatsnew, scripts/tools/site-notes.mjs).
  const notesLang = lang === "en" ? "" : ' lang="en"';
  const entries = CHANGELOG.map(
    (e, i) => html`<article class="card release" id="${releaseId(e.version)}${CHANGELOG.findIndex((x) => x.version === e.version) < i ? `-${e.platforms.join("-")}` : ""}"><div class="release-head"><h2 class="h2">${esc(e.version)}</h2><time datetime="${e.date}">${esc(e.date)}</time><span class="release-plat">${e.platforms.map((p) => `<span class="chip">${esc(t.labels.platforms[p])}</span>`).join(" ")}</span></div>${notes(e.version, lang) ? `${list(notes(e.version, lang)!)}<details><summary>${esc(afterCopy(lang).allNotes)}</summary><div${notesLang}>${list(e.items)}</div></details>` : `<div${notesLang}>${list(e.items)}</div>`}</article>`,
  );
  const main = html`${pageHero(ctx, "changelog", c.h1, c.lead, `<div class="cta-row">${dlLink(LINKS.windows, `${brand("windows", 18)}<span>${esc(t.cta.windows)}</span>`, "btn btn-primary", "windows")}${dlLink(LINKS.android, `${brand("android", 18)}<span>${esc(t.cta.android)}</span>`, "btn btn-secondary", "android")}</div>`)}
<section class="section-tight"><div class="wrap releases">${entries.join("")}</div></section>
${shareSection(ctx, c.seo.title)}`;
  return { title: c.seo.title, description: c.seo.description, og: { kicker: t.nav.changelog, headline: c.h1, sub: c.lead }, main };
}

export function notFound(ctx: Ctx): PageOut {
  const { t, lang } = ctx;
  const n = t.notFound;
  const main = html`<section class="hero"><div class="wrap">
<h1 class="display"><span class="grad">404</span></h1>
<h2 class="h2">${esc(n.h1)}</h2><p class="lead">${esc(n.lead)}</p>
<div class="cta-row"><a class="btn btn-primary" href="${pagePath(lang, "home")}">${icon("arrow", 18)}<span>${esc(n.back)}</span></a><a class="btn btn-secondary" href="${pagePath(lang, "download")}">${icon("download", 18)}<span>${esc(t.nav.download)}</span></a><a class="btn btn-secondary" href="${pagePath(lang, "faq")}">${icon("browser", 18)}<span>${esc(t.nav.faq)}</span></a></div>
<div class="foot-langs nf-langs">${LOCALES.map((x) => `<a href="${pagePath(x.code, "home")}" hreflang="${x.hreflang}" lang="${x.code}">${esc(x.name)}</a>`).join("")}</div>
<div class="hero-visual"></div>
</div></section>`;
  return { title: n.seo.title, description: n.seo.description, og: { kicker: "", headline: n.h1, sub: n.lead }, main };
}

export const RENDER: Record<PageId, (ctx: Ctx) => PageOut> = {
  home,
  features,
  windows,
  android,
  keyforge,
  atlas,
  safety,
  download,
  pricing,
  faq,
  changelog,
  privacy: (c) => legal(c, "privacy"),
  terms: (c) => legal(c, "terms"),
};
