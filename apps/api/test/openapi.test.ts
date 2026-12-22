/** The published contract lists exactly the routes the server has. */
import { readFileSync } from "node:fs";
import { AI_PROVIDERS } from "@autoflow/core";
import { expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/config.js";
import { makeApp, useTestDb } from "./helpers.js";

const db = useTestDb();
const doc = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");

it("documents every route, and no route that does not exist", () => {
  const documented = new Set<string>();
  let path = "";
  for (const line of doc.slice(doc.indexOf("\npaths:"), doc.indexOf("\ncomponents:")).split("\n")) {
    const p = /^ {2}(\/\S*):$/.exec(line);
    if (p) path = p[1]!;
    const m = /^ {4}(get|post|put|patch|delete):$/.exec(line);
    if (m) documented.add(`${m[1]!.toUpperCase()} ${path}`);
  }
  const served = new Set(
    makeApp(db)
      .app.routes.filter((r) => r.method !== "ALL" && r.method !== "OPTIONS")
      .map((r) => `${r.method} ${r.path.replace(/:(\w+)(\{[^}]*\})?/g, "{$1}").replace(/(.)\/$/, "$1")}`),
  );
  expect([...documented].sort()).toEqual([...served].sort());
});

it("names the production server, the relay providers and the limits in force", () => {
  expect(doc).toContain("url: https://api.autoflowmacro.com");
  expect(doc).toContain(`provider: { type: string, enum: [${AI_PROVIDERS.filter((p) => !p.local).map((p) => p.id).join(", ")}] }`);
  expect(doc).toContain(`at most ${DEFAULT_LIMITS.shares.maxPerOwner} links`);
  expect(doc).toContain(`burst ${DEFAULT_LIMITS.rate.global.capacity}, ${DEFAULT_LIMITS.rate.global.refillPerMinute} per minute`);
});
