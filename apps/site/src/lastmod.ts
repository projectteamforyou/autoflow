/**
 * When each page last changed, for the sitemap. With the day of the build on all 700 pages after every deployment,
 * search engines learn to ignore the dates. `content/lastmod.json` holds a fingerprint of what is on each page and the
 * day it became that; a page that no longer matches is dated today. After changing content, write the file anew and
 * commit it: UPDATE_LASTMOD=1 SKIP_OG=1 pnpm --filter @autoflow/site build
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LASTMOD, ROOT } from "./config.js";
import { hash } from "./util.js";

const FILE = join(ROOT, "content", "lastmod.json");
type Dates = Record<string, [fingerprint: string, day: string]>;
const known: Dates = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Dates) : {};
const now: Dates = {};

/** Title, description and the words of the page. Markup, icons and file names may change without the page being another. */
export function changedOn(path: string, meta: { title: string; description: string }, main: string): string {
  const words = main.replace(/<svg[\s\S]*?<\/svg>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const print = hash(`${meta.title}\n${meta.description}\n${words}`);
  const before = known[path];
  now[path] = [print, before?.[0] === print ? before[1] : LASTMOD];
  return now[path]![1];
}

export function saveDates(): void {
  writeFileSync(FILE, `{\n${Object.keys(now).sort().map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(now[k])}`).join(",\n")}\n}\n`);
}
