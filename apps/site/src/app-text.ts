/**
 * Names the site shares with the app (templates, their categories and risk) come from the app's own translations, so that
 * a template is called the same on both.
 */
import { readFileSync } from "node:fs";
import * as enModule from "../../web/src/i18n/en.js";

const en = Object.values(enModule).find((v) => typeof v === "object" && v !== null && "nav.home" in (v as object)) as unknown as Record<string, string>;
const loaded = new Map<string, Record<string, string>>();

export function appText(lang: string, key: string): string {
  let dict = loaded.get(lang);
  if (!dict) {
    dict = lang === "en" ? en : (JSON.parse(readFileSync(new URL(`../../web/src/i18n/locales/${lang}.json`, import.meta.url), "utf8")) as Record<string, string>);
    loaded.set(lang, dict);
  }
  const text = dict[key] ?? en[key];
  if (!text) throw new Error(`the app has no text "${key}"`);
  return text;
}

export const appTemplate = (lang: string, id: string) => ({ n: appText(lang, `tpl.${id}.name`), d: appText(lang, `tpl.${id}.desc`) });
