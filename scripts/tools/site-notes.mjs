#!/usr/bin/env node
// Copies the Play "What's new" texts (store/whatsnew, 12 languages) of the current version into apps/site/content/notes.json,
// from which the site shows each release in the reader's language. Run after writing the notes of a release;
// check-listing.mjs fails when it was forgotten.
//   node scripts/tools/site-notes.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NOTES = join(root, 'apps/site/content/notes.json');
export const LOCALES = { 'en-US': 'en', 'ko-KR': 'ko', 'ja-JP': 'ja', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW', 'es-ES': 'es', 'fr-FR': 'fr', 'de-DE': 'de', 'pt-BR': 'pt-BR', 'ru-RU': 'ru', vi: 'vi', id: 'id' };

/** "AutoFlow 1.5.4\n• …\n• …" → { version, items } */
export function parseNote(text) {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const version = /(\d+\.\d+\.\d+)/.exec(head)?.[1];
  const items = lines.map((l) => l.replace(/^\s*[•\-*]\s*/, '').trim()).filter(Boolean);
  return version && items.length ? { version, items } : null;
}

export function currentNotes() {
  const out = {};
  for (const [store, lang] of Object.entries(LOCALES)) {
    const n = parseNote(readFileSync(join(root, 'store/whatsnew', `whatsnew-${store}`), 'utf8'));
    if (n) (out[n.version] ??= {})[lang] = n.items;
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = JSON.parse(readFileSync(NOTES, 'utf8'));
  for (const [version, langs] of Object.entries(currentNotes())) all[version] = { ...all[version], ...langs };
  writeFileSync(NOTES, `${JSON.stringify(all, null, 1)}\n`);
  console.log(`site notes: ${Object.keys(all).length} versions`);
}
