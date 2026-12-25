/**
 * Pictures of the real app for the landing page, one pair per language: public/img/app/<lang>-pc.webp and <lang>-phone.webp.
 * Committed, so the build needs no browser. Take them again when the editor changes visibly:
 *
 *   pnpm --filter @autoflow/web build, serve apps/web/dist, then
 *   BASE=http://localhost:4173/ node apps/site/scripts/app-shots.mjs [lang…]
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(here, "../../web/package.json"))("playwright-core");
const sharp = createRequire(join(here, "../package.json"))("sharp");
const OUT = join(here, "../public/img/app");
const BASE = process.env.BASE ?? "http://localhost:4173/";
const LANGS = ["en", "ko", "ja", "zh-CN", "zh-TW", "es", "fr", "de", "pt-BR", "ru", "vi", "id"];
mkdirSync(OUT, { recursive: true });

const idb = (p, fn, arg) =>
  p.evaluate(
    ([body, a]) =>
      new Promise((done, fail) => {
        const o = indexedDB.open("autoflow");
        o.onerror = () => fail(o.error);
        o.onsuccess = () => {
          const tx = o.result.transaction(["kv", "flows"], "readwrite");
          new Function("tx", "a", body)(tx, a);
          tx.oncomplete = () => (o.result.close(), done());
        };
      }),
    [fn, arg],
  );

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
for (const lang of process.argv.length > 2 ? process.argv.slice(2) : LANGS) {
  for (const [name, viewport, scale, width] of [["pc", { width: 1280, height: 800 }, 1.5, 1600], ["phone", { width: 390, height: 800 }, 2, 640]]) {
    const c = await browser.newContext({ viewport, deviceScaleFactor: scale, locale: lang, colorScheme: "light", reducedMotion: "reduce", hasTouch: name === "phone", isMobile: name === "phone" });
    // Neither statistics nor updates: nothing leaves this computer.
    await c.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    const p = await c.newPage();
    await p.goto(`${BASE}#/welcome`);
    await p.locator(".onboard").waitFor();
    await idb(p, 'const g = tx.objectStore("kv").get("settings"); g.onsuccess = () => tx.objectStore("kv").put({ ...(g.result ?? {}), ...a }, "settings");', { onboarded: true, locale: lang, theme: "light", defaultMode: "easy" });
    await p.reload();
    await p.goto(`${BASE}#/new/multiClick`);
    await p.locator(".easy-wrap").waitFor();
    const board = p.locator(".point-board");
    await board.waitFor();
    const size = await board.boundingBox();
    for (const [x, y] of [[0.24, 0.32], [0.52, 0.62], [0.78, 0.38]]) await board.click({ position: { x: size.width * x, y: size.height * y } });
    // Both belong to the browser version only; the installed apps do not have them.
    await p.addStyleTag({ content: '.trial-chip, .sidebar a[href="#/fleet"][style], .toasts { display: none !important; } *:focus { outline: none !important; box-shadow: none !important; }' });
    for (const e of await p.locator("#main, #main *").all()) if (await e.evaluate((x) => x.scrollTop > 0)) await e.evaluate((x) => x.scrollTo(0, 0));
    await p.mouse.move(2, 2);
    await p.waitForTimeout(1500);
    const png = await p.screenshot();
    await sharp(png).resize({ width }).webp({ quality: 82 }).toFile(join(OUT, `${lang}-${name}.webp`));
    await c.close();
  }
  console.log(lang);
}
await browser.close();
