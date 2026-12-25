import { describe, expect, it } from "vitest";
import {
  ExprError,
  InputProfileSchema,
  eventsToSteps,
  importFlow,
  explainFlowEn,
  interpolate,
  resolveActiveProfile,
  type RecordedEvent,
  FlowRun,
  SandboxBackend,
  analyzeRisk,
  analyzeRiskWithCalls,
  calledFlows,
  applyEasy,
  upgradeEasyLimits,
  lintFlow,
  defaultEasyModel,
  toEasy,
  createFlow,
  createVirtualClock,
  evalExpr,
  isLocalNetworkUrl,
  licenseCheckSymbol,
  normalizeLicenseKey,
  parseFlow,
  sanitizeForSharing,
  type Flow,
  type Step,
  type Value,
} from "../src/index.js";

const mk = (steps: unknown[], extra: Partial<Flow> = {}): Flow => {
  const p = parseFlow({ ...createFlow({ name: "t" }), steps, ...extra });
  if (!p.ok) throw new Error(JSON.stringify(p.issues));
  return p.flow;
};

describe("engine: stop() reaches loops whose bodies never wait", () => {
  const busy = (clock: boolean) => async (steps: unknown[]) => {
    const base = createFlow({ name: "t" });
    const flow = mk(steps, {
      variables: [{ name: "n", type: "number", initial: 0 }] as Flow["variables"],
      limits: { ...base.limits, maxIterations: 100_000_000, maxActions: 100_000_000, maxDurationMs: 3_600_000 },
    });
    const r = new FlowRun(flow, new SandboxBackend(), { skipCountdown: true, ...(clock ? { clock: createVirtualClock() } : {}) });
    const done = r.start();
    await new Promise((res) => setTimeout(res, 50));
    const t0 = Date.now();
    r.stop("test");
    const result = await done;
    return { result, ms: Date.now() - t0 };
  };
  const inc = { id: "s", type: "setVar", name: "n", value: "n + 1" };

  for (const virtual of [false, true]) {
    const go = busy(virtual);
    it(`forever loop (${virtual ? "virtual" : "real"} clock)`, async () => {
      const { result, ms } = await go([{ id: "l", type: "loop", mode: "forever", body: [inc] }]);
      expect(result.status).toBe("stopped");
      expect(result.reason).toBe("test");
      expect(ms).toBeLessThan(1000);
      expect(result.vars.n as number).toBeGreaterThan(0);
    });
  }

  it("forEach over a long list", async () => {
    const { result, ms } = await busy(true)([
      { id: "o", type: "loop", mode: "forever", body: [{ id: "f", type: "forEach", list: "range(100000)", itemVar: "x", body: [inc] }] },
    ]);
    expect(result.status).toBe("stopped");
    expect(ms).toBeLessThan(1000);
  });

  it("goto (on-error jump) cycles", async () => {
    const { result, ms } = await busy(true)([
      { id: "a", type: "setVar", name: "n", value: "n + 1" },
      { id: "b", type: "setVar", name: "n", value: "nope", onError: { strategy: "goto", gotoStepId: "a" } },
    ]);
    expect(result.status).toBe("stopped");
    expect(ms).toBeLessThan(1000);
  });

  it("virtual-clock runs stay fast and deterministic", async () => {
    const flow = mk([{ id: "l", type: "loop", mode: "count", count: 2000, body: [inc] }], {
      variables: [{ name: "n", type: "number", initial: 0 }] as Flow["variables"],
    });
    const t0 = Date.now();
    const result = await new FlowRun(flow, new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock(1_000_000) }).start();
    expect(result.status).toBe("completed");
    expect(result.vars.n).toBe(2000);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("expressions: bounded work", () => {
  it("charges deep equality on shared nested lists to the step budget", () => {
    let v: Value = [1];
    for (let i = 0; i < 40; i++) v = [v, v];
    const env = { vars: { v, w: [v] } };
    const t0 = Date.now();
    expect(() => evalExpr("v == v", env)).toThrow(ExprError);
    expect(() => evalExpr("v != v", env)).toThrow(/too expensive/);
    expect(() => evalExpr("contains(w, v)", env)).toThrow(/too expensive/);
    expect(Date.now() - t0).toBeLessThan(1000);
    // Ordinary comparisons are unaffected.
    expect(evalExpr("[1, [2, 3]] == [1, [2, 3]]", { vars: {} })).toBe(true);
    expect(evalExpr("contains([[1], [2]], [2])", { vars: {} })).toBe(true);
  });

  it("rejects a self-nesting list (v = [v, v]) once its total node count passes the list limit", async () => {
    // 25 levels of `[v, v]` would be 2^25 leaves behind a top-level length of 2.
    let v: Value = 1;
    let depth = 0;
    const t0 = Date.now();
    expect(() => {
      for (; depth < 25; depth++) v = evalExpr("[v, v]", { vars: { v } });
    }).toThrow(/list too large/);
    expect(depth).toBeGreaterThanOrEqual(10);
    expect(depth).toBeLessThan(25);
    expect(Date.now() - t0).toBeLessThan(1000);
    // Same through the engine: setVar v = [v, v] in a loop fails the run instead of exhausting memory.
    const flow = mk([{ id: "l", type: "loop", mode: "count", count: 30, body: [{ id: "s", type: "setVar", name: "v", value: "[v, v]" }] }], {
      variables: [{ name: "v", type: "list", initial: [1] }] as Flow["variables"],
    });
    const result = await new FlowRun(flow, new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock() }).start();
    expect(result.status).toBe("failed");
    expect(result.error?.message).toMatch(/list too large/);
    // Ordinary nesting is unaffected.
    expect(evalExpr("len([[1, [2]], [3]])", { vars: {} })).toBe(2);
  });

  it("range() rejects bounds beyond the safe-integer range instead of hanging", () => {
    for (const src of ["range(1e17, 1e17 + 32)", "range(-1e17, -1e17 + 5)", "range(1e300)", "range(0 - 1e300, 0)"]) {
      expect(() => evalExpr(src, { vars: {} }), src).toThrow(ExprError);
    }
    expect(evalExpr("range(2, 5)", { vars: {} })).toEqual([2, 3, 4]);
    expect(evalExpr("range(0.5, 3)", { vars: {} })).toEqual([0.5, 1.5, 2.5]);
  });
});

describe("engine: variables named like Object.prototype members", () => {
  it("treats __proto__ / constructor as ordinary variables", async () => {
    const flow = mk(
      [
        { id: "a", type: "setVar", name: "__proto__", value: "[1, 2]" },
        { id: "b", type: "setVar", name: "n", value: "len(__proto__) + len(constructor)" },
      ],
      {
        variables: [
          { name: "__proto__", type: "list", initial: [] },
          { name: "constructor", type: "string" },
          { name: "n", type: "number", initial: 0 },
        ] as Flow["variables"],
      },
    );
    const result = await new FlowRun(flow, new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock(), inputs: {} }).start();
    expect(result.status).toBe("completed");
    expect(Object.prototype.hasOwnProperty.call(result.vars, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result.vars, "__proto__")?.value).toEqual([1, 2]);
    expect(result.vars.constructor).toBe("");
    expect(result.vars.n).toBe(2);
  });
});

describe("risk: dynamic and local targets", () => {
  const risk = (steps: unknown[]) => analyzeRisk(mk(steps));
  const keys = (steps: unknown[]) => risk(steps).findings.map((f) => f.key);

  it("dynamic openUrl needs confirmation", () => {
    const r = risk([{ id: "o", type: "openUrl", url: "https://my{{'ba'}}nk.com/trans{{'fer'}}" }]);
    expect(r.needsConfirm).toBe(true);
    expect(r.findings.map((f) => f.key)).toContain("risk.dynamicUrl");
    expect(risk([{ id: "o", type: "openUrl", url: "https://example.com/" }]).needsConfirm).toBe(false);
  });

  it("values handed to a program need confirmation, secrets above all", () => {
    const launch = (...args: string[]) => [{ id: "l", type: "launchApp", app: "notepad.exe", args }];
    expect(risk(launch("a.txt")).needsConfirm).toBe(false);
    expect(risk(launch("{{file}}")).needsConfirm).toBe(true);
    expect(keys(launch("{{file}}"))).toContain("risk.launchVars");
    expect(keys(launch("-c", "https://e.x/?{{secret:bank}}"))).toContain("risk.secretExposed");
    expect(keys([{ id: "w", type: "window", op: "focus", match: { title: "{{ secret:x }}" } }])).toContain("risk.secretExposed");
  });

  it("http GET with interpolated url/headers or a local host needs confirmation", () => {
    const get = (url: string, headers: Record<string, string> = {}) => [{ id: "h", type: "http", method: "GET", url, headers }];
    expect(risk(get("https://example.com/data")).needsConfirm).toBe(false);
    expect(keys(get("https://example.com/?q={{name}}"))).toContain("risk.dynamicUrl");
    expect(risk(get("https://example.com/?q={{name}}")).needsConfirm).toBe(true);
    const hdr = risk(get("https://example.com/", { Authorization: "Bearer {{secret:tok}}" }));
    expect(hdr.needsConfirm).toBe(true);
    expect(hdr.findings.map((f) => f.key)).toContain("risk.requestVars");
    for (const u of [
      "http://localhost:8080/",
      "http://LOCALHOST./",
      "http://api.localhost/",
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://10.1.2.3/",
      "http://172.16.0.1/",
      "http://172.31.255.255/",
      "http://192.168.0.1/admin",
      "http://169.254.169.254/latest/meta-data",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:192.168.1.1]/",
    ]) {
      const r = risk(get(u));
      expect(r.needsConfirm, u).toBe(true);
      expect(r.findings.map((f) => f.key), u).toContain("risk.localNetwork");
    }
    for (const u of ["http://172.32.0.1/", "http://8.8.8.8/", "http://[2001:db8::1]/", "https://localhost.example.com/"]) {
      expect(isLocalNetworkUrl(u), u).toBe(false);
    }
  });

  it("file append and copy need confirmation", () => {
    for (const op of ["append", "copy"]) {
      expect(risk([{ id: "f", type: "file", op, path: "a.txt", dest: "b.txt", content: "x" }]).needsConfirm, op).toBe(true);
    }
    expect(risk([{ id: "f", type: "file", op: "read", path: "a.txt" }]).needsConfirm).toBe(false);
  });
});

describe("license check symbol", () => {
  it("documents the one adjacent swap Luhn mod 32 cannot see (0 <-> Z)", () => {
    const tail = "5".repeat(17);
    expect(licenseCheckSymbol(`0Z${tail}`)).toBe(licenseCheckSymbol(`Z0${tail}`));
    const body = `Z0${tail}${licenseCheckSymbol(`0Z${tail}`)}`;
    expect(normalizeLicenseKey(body)).not.toBeNull();
    // Every other adjacent swap is caught.
    expect(licenseCheckSymbol(`12${tail}`)).not.toBe(licenseCheckSymbol(`21${tail}`));
    expect(licenseCheckSymbol(`0Y${tail}`)).not.toBe(licenseCheckSymbol(`Y0${tail}`));
  });
});

describe("sharing: literal credentials never pass as secret-only", () => {
  it("replaces literal header values and keeps pure secret references", () => {
    const headers: Record<string, string> = {
      "X-Api-Key": "sk-ABCdef ",
      Authorization: "Bearer {{secret:tok}}",
      "X-Auth-Token": "",
      "Api-Key": " {{secret:a}} {{secret:b}} ",
      Cookie: "Bearer sk-live",
      "Proxy-Authorization": "Basic ",
    };
    const flow = mk([{ id: "h", type: "http", method: "GET", url: "https://example.com/", headers }]);
    const out = sanitizeForSharing(flow).steps[0] as Extract<Step, { type: "http" }>;
    expect(out.headers["X-Api-Key"]).toBe("{{secret:http_x_api_key}}");
    expect(out.headers.Authorization).toBe("Bearer {{secret:tok}}");
    expect(out.headers["X-Auth-Token"]).toBe("");
    expect(out.headers["Api-Key"]).toBe(" {{secret:a}} {{secret:b}} ");
    expect(out.headers.Cookie).toBe("Bearer {{secret:http_cookie}}");
    expect(out.headers["Proxy-Authorization"]).toBe("Basic {{secret:http_proxy_authorization}}");
  });
});

describe("2026-11-27 audit", () => {
  const click = (id: string, extra: Record<string, unknown> = {}): Step => ({ id, type: "click", target: { kind: "point", x: 0.5, y: 0.5, space: "normalized" }, button: "left", clicks: 1, holdMs: 0, modifiers: [], ...extra }) as Step;
  const wait = (id: string): Step => ({ id, type: "wait", ms: 250, jitterMs: 0 }) as Step;
  const easyShaped = (loopExtra: Record<string, unknown> = {}, clickExtra: Record<string, unknown> = {}, before: Step[] = []): Flow => {
    const r = parseFlow({
      ...createFlow({ name: "x" }),
      mode: "pro",
      steps: [...before, { id: "L", type: "loop", mode: "count", count: 3, body: [click("c", clickExtra), wait("w")], ...loopExtra }],
      hotkeys: { start: { key: "F6", modifiers: ["ctrl"] }, stop: { key: "Escape", modifiers: ["ctrl", "alt"] } },
    });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    return r.flow;
  };

  it("Easy mode is offered only when its model can hold everything in the flow", () => {
    expect(toEasy(easyShaped())).not.toBeNull();
    expect(toEasy(easyShaped({ label: "Farm loop" }))).toBeNull();
    expect(toEasy(easyShaped({ stepTimeoutMs: 60_000 }))).toBeNull();
    expect(toEasy(easyShaped({ onError: { strategy: "retry", retries: 3, backoffMs: 500 } }))).toBeNull();
    expect(toEasy(easyShaped({}, { stepTimeoutMs: 2000 }))).toBeNull();
    expect(toEasy(easyShaped({}, { breakpoint: true }))).toBeNull();
    expect(toEasy(easyShaped({}, {}, [{ id: "note", type: "log", level: "info", message: "later", disabled: true } as Step]))).toBeNull();
  });

  it("clearing the start hotkey in Easy mode clears it on the flow", () => {
    const flow = easyShaped();
    const m = toEasy(flow)!;
    expect(applyEasy(flow, m).hotkeys.start).toEqual({ key: "F6", modifiers: ["ctrl"] });
    expect(applyEasy(flow, { ...m, startHotkey: undefined }).hotkeys.start).toBeUndefined();
  });

  it("the risk report of a caller covers the flows it runs", () => {
    const callee = { ...createFlow({ name: "callee", id: "f_callee" }), steps: [{ id: "h", type: "http", method: "POST", url: "https://example.com/x", headers: {}, body: "{{secret:k}}", timeoutMs: 5000 } as Step] };
    const caller = { ...createFlow({ name: "caller", id: "f_caller" }), steps: [{ id: "r", type: "runFlow", flowId: "f_callee" } as Step] };
    const resolve = (id: string) => (id === "f_callee" ? callee : id === "f_caller" ? caller : undefined);
    expect(analyzeRisk(callee).needsConfirm).toBe(true);
    expect(analyzeRisk(caller).needsConfirm).toBe(false);
    expect(analyzeRiskWithCalls(caller, resolve).needsConfirm).toBe(true);
    expect(FlowRun.preflight(caller as Flow, "web", resolve as (id: string) => Flow | undefined).risk.needsConfirm).toBe(true);
    // A cycle or an unknown id does not loop or throw.
    const loopy = { ...caller, steps: [...caller.steps, { id: "r2", type: "runFlow", flowId: "f_caller" } as Step, { id: "r3", type: "runFlow", flowId: "f_missing" } as Step] };
    expect(analyzeRiskWithCalls(loopy, resolve).needsConfirm).toBe(true);
  });

  it("Halt ends an open sandbox question instead of waiting for an answer", async () => {
    const backend = new SandboxBackend({ platform: "web", confirm: () => new Promise<boolean>(() => undefined) });
    const ctrl = new AbortController();
    const asked = backend.confirm("Continue?", ctrl.signal);
    ctrl.abort(new Error("halt"));
    await expect(asked).rejects.toThrow("halt");
  });

  it("a called flow gets its own declared variables; the caller's values win", async () => {
    const callee = mk([{ id: "s", type: "setVar", name: "out", value: 'greeting + "!"' }], {
      id: "f_callee",
      variables: [
        { name: "greeting", type: "string", initial: "hi" },
        { name: "out", type: "string", initial: "" },
      ] as Flow["variables"],
    });
    const run = async (callerVars: Flow["variables"]) => {
      const caller = mk([{ id: "r", type: "runFlow", flowId: "f_callee" }], { variables: callerVars });
      const fr = new FlowRun(caller, new SandboxBackend({ platform: "web" }), { skipCountdown: true, clock: createVirtualClock(), resolveFlow: (id) => (id === "f_callee" ? callee : undefined), inputs: { greeting: "from input" } });
      const r = await fr.start();
      return { status: r.status, out: r.vars.out };
    };
    // Not declared by the caller: the callee's own initial value is used (run inputs are for the caller only).
    expect(await run([])).toEqual({ status: "completed", out: "hi!" });
    // Declared by the caller: its value is kept.
    expect(await run([{ name: "greeting", type: "string", initial: "yo" }] as Flow["variables"])).toEqual({ status: "completed", out: "from input!" });
  });

  it("calledFlows lists what a native executor needs besides the flow itself", () => {
    const f = (id: string, calls: string[], disabled = false) => ({ ...createFlow({ name: id, id }), steps: calls.map((c, i) => ({ id: `${id}_${i}`, type: "runFlow", flowId: c, ...(disabled ? { disabled: true } : {}) }) as Step) });
    const all = [f("f_a", ["f_b", "f_missing"]), f("f_b", ["f_c", "f_a"]), f("f_c", []), f("f_d", ["f_c"], true), f("f_e", [])];
    const resolve = (id: string) => all.find((x) => x.id === id);
    expect(calledFlows([all[0]!], resolve).map((x) => x.id)).toEqual(["f_b", "f_c"]); // transitive, cycle-safe, unknown skipped
    expect(calledFlows([all[3]!], resolve)).toEqual([]); // a disabled call is not followed
    expect(calledFlows([all[0]!, all[1]!], resolve).map((x) => x.id)).toEqual(["f_c"]); // roots are not repeated
    expect(calledFlows([all[4]!], resolve)).toEqual([]);
  });
});

describe("2026-11-29 audit", () => {
  it("the practice sandbox copies and moves files like a real device", async () => {
    const flow = mk([
      { id: "w", type: "file", op: "write", path: "a.txt", content: "hello" },
      { id: "c", type: "file", op: "copy", path: "a.txt", dest: "b.txt" },
      { id: "m", type: "file", op: "move", path: "a.txt", dest: "c.txt" },
      { id: "rb", type: "file", op: "read", path: "b.txt", resultVar: "b" },
      { id: "rc", type: "file", op: "read", path: "c.txt", resultVar: "c" },
      { id: "ea", type: "file", op: "exists", path: "a.txt", resultVar: "a" },
    ]);
    const r = await new FlowRun(flow, new SandboxBackend({ platform: "windows" }), { skipCountdown: true, clock: createVirtualClock(), confirmRisk: async () => true }).start();
    expect(r.status).toBe("completed");
    expect({ a: r.vars.a, b: r.vars.b, c: r.vars.c }).toEqual({ a: false, b: "hello", c: "hello" });
  });
});

describe("2026-11-29 audit: sharing", () => {
  it("drag steps lose their local image references too", () => {
    const img = (ref: string) => ({ kind: "image", ref, confidence: 0.9 });
    const flow = mk([{ id: "d", type: "drag", from: img("img_from.png"), to: img("img_to.png") }]);
    const d = sanitizeForSharing(flow).steps[0] as Extract<Step, { type: "drag" }>;
    expect([d.from, d.to].map((t) => (t.kind === "image" ? t.ref : null))).toEqual(["", ""]);
  });
});

describe("hardening: polling waits never overshoot their timeout", () => {
  const run = async (steps: unknown[]) => {
    const r = await new FlowRun(mk(steps), new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock(0) }).start();
    return r;
  };
  it("waitFor with pollMs 60 s and timeout 1 s fails after 1 s", async () => {
    const r = await run([{ id: "w", type: "waitFor", condition: { expr: "false" }, timeoutMs: 1000, pollMs: 60_000 }]);
    expect(r.status).toBe("failed");
    expect(r.error?.message).toBe("condition not met within 1000 ms");
    expect(r.durationMs).toBe(1000);
  });
  it("waitForPixel with pollMs 60 s and timeout 1 s fails after 1 s", async () => {
    const r = await run([{ id: "p", type: "waitForPixel", at: { kind: "point", x: 1, y: 1 }, color: "#123456", tolerance: 0, timeoutMs: 1000, pollMs: 60_000 }]);
    expect(r.status).toBe("failed");
    expect(r.error?.message).toBe("pixel condition not met within 1000 ms");
    expect(r.durationMs).toBe(1000);
  });
});

describe("hardening: local-network hostnames", () => {
  it("treats .local/.home.arpa/.lan/.internal and single-label hosts as local", () => {
    for (const u of ["http://printer.local/", "http://router.home.arpa/", "http://nas.lan:5000/", "http://metadata.google.internal/", "http://router/", "http://nas:8080/x", "http://router./"]) {
      expect(isLocalNetworkUrl(u), u).toBe(true);
      expect(analyzeRisk(mk([{ id: "h", type: "http", method: "GET", url: u }])).needsConfirm, u).toBe(true);
    }
    for (const u of ["http://example.com/", "http://example.local.com/", "http://{{host}}/", "http://[2001:db8::1]/", "http://3627734534/", "foo://router/"]) {
      expect(isLocalNetworkUrl(u), u).toBe(false);
    }
  });
});

describe("hardening: number literals out of range", () => {
  it("refuses literals that overflow to Infinity", () => {
    for (const e of ["1e400", "-1e400", "1 < 1e400", "x + 1e999"]) {
      expect(() => evalExpr(e, { vars: { x: 1 } }), e).toThrow("number out of range");
    }
    expect(evalExpr("1.7976931348623157e308", { vars: {} })).toBe(1.7976931348623157e308);
  });
});

describe("Easy mode: run limits fit what the model asks for", () => {
  const easyFlow = (m: Partial<import("../src/index.js").EasyModel>) => {
    const base = createFlow({ name: "e" }); // default limits: 10 min, 100 000 actions, 1 000 000 rounds
    return applyEasy(base, { ...defaultEasyModel("click"), ...m });
  };
  const run = (flow: Flow) => new FlowRun(flow, new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock() }).start();

  it("repeat 10 000 times every 250 ms runs to the end instead of stopping at the 10-minute default", async () => {
    const flow = easyFlow({ repeat: { mode: "count", count: 10_000 } });
    expect(flow.limits.maxDurationMs).toBeGreaterThan(10_000 * 250);
    const r = await run(flow);
    expect(r.status).toBe("completed");
    expect(r.actions).toBe(10_000);
  });

  it("a long count of a fast multi-point clicker is not cut by the action or round limits", () => {
    const pts = [0.2, 0.4, 0.6].map((x) => ({ x, y: 0.5, button: "left" as const, clicks: 1 as const, holdMs: 0 }));
    const flow = easyFlow({ kind: "multiClick", points: pts, intervalMs: 10, repeat: { mode: "count", count: 2_000_000 } });
    expect(flow.limits.maxActions).toBeGreaterThanOrEqual(6_000_000);
    expect(flow.limits.maxIterations).toBeGreaterThanOrEqual(2_000_000);
    expect(parseFlow(flow).ok).toBe(true);
  });

  it("until stopped / for a while: the time limit, not the action count, ends a fast clicker", async () => {
    const base = createFlow({ name: "e", limits: { maxDurationMs: 2 * 3_600_000 } });
    const flow = applyEasy(base, { ...defaultEasyModel("click"), intervalMs: 50, repeat: { mode: "untilStopped" } });
    expect(flow.limits.maxDurationMs).toBe(2 * 3_600_000);
    expect(flow.limits.maxActions).toBeGreaterThanOrEqual((2 * 3_600_000) / 50);
    const r = await run(flow);
    expect(r.status).toBe("failed");
    expect(r.reason).toMatch(/maximum run time/);
    const d = applyEasy(createFlow({ name: "d" }), { ...defaultEasyModel("keys"), intervalMs: 50, repeat: { mode: "duration", ms: 3 * 3_600_000 } });
    expect(d.limits.maxActions).toBeGreaterThanOrEqual((3 * 3_600_000) / 50);
  }, 30_000); // about 100 000 rounds: 2-3 s alone, longer on a busy runner

  it("limits are only raised, never lowered, and stay within the schema", () => {
    const base = createFlow({ name: "e", limits: { maxDurationMs: 3_600_000, maxActions: 5_000_000, maxIterations: 9_000_000 } });
    const small = applyEasy(base, { ...defaultEasyModel("click"), repeat: { mode: "count", count: 3 } });
    expect(small.limits).toMatchObject({ maxDurationMs: 3_600_000, maxActions: 5_000_000, maxIterations: 9_000_000 });
    const huge = applyEasy(base, { ...defaultEasyModel("click"), intervalMs: 3_600_000, repeat: { mode: "count", count: 10_000_000 } });
    expect(huge.limits.maxDurationMs).toBe(7 * 86_400_000);
    expect(parseFlow(huge).ok).toBe(true);
  });
});

describe("Easy flows saved before the limits fix are brought up to date", () => {
  // What 1.3.5 saved: the Easy steps with the default limits (10 min, 100 000 actions, 1 000 000 rounds).
  const old = (m: Partial<import("../src/index.js").EasyModel>, limits: Partial<Flow["limits"]> = {}): Flow => {
    const base = createFlow({ name: "e" });
    const fresh = applyEasy(base, { ...defaultEasyModel("click"), ...m });
    return { ...fresh, limits: { ...base.limits, ...limits } };
  };

  it("raises default limits that cut the run short, and the run then finishes", async () => {
    const flow = old({ repeat: { mode: "count", count: 10_000 } });
    expect(flow.limits.maxDurationMs).toBe(600_000);
    const up = upgradeEasyLimits(flow);
    expect(up.limits.maxDurationMs).toBeGreaterThan(10_000 * 250);
    expect(up.revision).toBe(flow.revision);
    expect(up.updatedAt).toBe(flow.updatedAt);
    const r = await new FlowRun(up, new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock() }).start();
    expect(r.status).toBe("completed");
  });

  it("keeps a limit the user changed, Pro flows and flows that already fit (same object)", () => {
    const custom = old({ repeat: { mode: "count", count: 10_000 } }, { maxDurationMs: 5 * 60_000 });
    expect(upgradeEasyLimits(custom).limits.maxDurationMs).toBe(5 * 60_000);
    const small = old({ repeat: { mode: "count", count: 3 } });
    expect(upgradeEasyLimits(small)).toBe(small);
    const pro = { ...old({ repeat: { mode: "count", count: 10_000 } }), mode: "pro" as const };
    expect(upgradeEasyLimits(pro)).toBe(pro);
    const fast = old({ intervalMs: 10, repeat: { mode: "count", count: 50_000 } });
    const up = upgradeEasyLimits(fast);
    expect(up.limits.maxActions).toBeGreaterThanOrEqual(50_000);
    expect(parseFlow(up).ok).toBe(true);
  });
});

describe("lint: steps that cannot do anything until the user fills them in", () => {
  const img = (ref: string) => ({ kind: "image", ref, confidence: 0.9 });
  it("warns about an empty Type text and about image targets without an image (shared flows)", () => {
    const f = mk([
      { id: "t", type: "type", text: "", perCharDelayMs: 0 },
      { id: "fi", type: "findImage", target: img(""), resultVar: "found", timeoutMs: 1000 },
      { id: "c", type: "click", target: img(" "), button: "left", clicks: 1, holdMs: 0, modifiers: [] },
      { id: "d", type: "drag", from: { kind: "current" }, to: img(""), button: "left", durationMs: 100 },
      { id: "ok", type: "findImage", target: img("img_1"), resultVar: "found2", timeoutMs: 1000 },
    ]);
    const issues = lintFlow(f);
    expect(issues.filter((i) => i.key === "lint.typeEmpty").map((i) => i.stepId)).toEqual(["t"]);
    const missing = issues.filter((i) => i.key === "lint.imageMissing");
    expect(missing.map((i) => i.stepId)).toEqual(["fi", "c", "d"]);
    expect(missing.every((i) => i.severity === "warning")).toBe(true);
  });
  it("a shared copy of a flow with images still has no lint errors (the Atlas gate refuses errors)", () => {
    const f = mk([{ id: "fi", type: "findImage", target: img("img_1"), resultVar: "found", timeoutMs: 1000 }]);
    const shared = sanitizeForSharing(f);
    expect(lintFlow(shared).filter((i) => i.severity === "error")).toEqual([]);
    expect(lintFlow(shared).map((i) => i.key)).toContain("lint.imageMissing");
  });
});

describe("recording always saves and types what was typed", () => {
  const typed = (text: string): RecordedEvent[] => [...text].map((key, i) => ({ t: i * 5, kind: "keyDown" as const, key, modifiers: [] }));
  const texts = (steps: Step[]) => steps.map((s) => (s.type === "type" ? interpolate(s.text, { vars: {} }) : "?")).join("");

  it("splits a recording of more than 2000 steps into numbered groups", () => {
    const events: RecordedEvent[] = [];
    for (let i = 0; i < 3000; i++) events.push({ t: i * 1000, kind: "mouseDown", x: i % 700, y: 5, button: "left" }, { t: i * 1000 + 20, kind: "mouseUp", x: i % 700, y: 5, button: "left" });
    const steps = eventsToSteps(events);
    expect(steps.map((s) => (s.type === "group" ? s.name : s.type))).toEqual(["1–1000", "1001–2000", "2001–3000", "3001–4000", "4001–5000", "5001–5999"]);
    mk([{ id: "outer", type: "group", name: "Recording", body: steps }]);
    expect(eventsToSteps(events.slice(0, 2000)).every((s) => s.type !== "group")).toBe(true);
  });

  it("keeps typed braces as text instead of turning them into a placeholder", () => {
    for (const text of ["Hi {{name}}!", "{{{a}}}", "{{ }}", "{{secret:x}}", "{{{{b}}{{c}}"]) {
      const steps = eventsToSteps(typed(text));
      expect(texts(steps)).toBe(text);
    }
    // Ordinary text and lone braces stay as they are.
    expect(eventsToSteps(typed("if (a) { b }} {{")).map((s) => (s as { text?: string }).text)).toEqual(["if (a) { b }} {{"]);
  });

  it("continues text beyond one step's limit in the next step, and caps a button held for days", () => {
    const text = "{{a}} b ".repeat(2000);
    const steps = eventsToSteps(typed(text));
    mk(steps);
    expect(texts(steps)).toBe(text);
    mk(eventsToSteps([{ t: 0, kind: "mouseDown", x: 1, y: 1, button: "left" }, { t: 2e8, kind: "mouseUp", x: 1, y: 1, button: "left" }]));
  });
});

describe("lint: settings that cannot work", () => {
  const keys = (steps: unknown[], extra: Partial<Flow> = {}, opts = {}) => lintFlow(mk(steps, extra), opts).map((i) => `${i.severity} ${i.key}`);
  const trigger = (t: unknown) => ({ trigger: t as Flow["trigger"] });

  it("a schedule that ends before it starts, and triggers without an app", () => {
    const sch = (startAt: string, endAt: string) => keys([], trigger({ type: "schedule", everyMs: 60_000, startAt, endAt }));
    expect(sch("2026-02-01T00:00:00Z", "2026-01-01T00:00:00Z")).toContain("warning lint.scheduleWindow");
    expect(sch("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z")).not.toContain("warning lint.scheduleWindow");
    expect(keys([], trigger({ type: "schedule", everyMs: 60_000, endAt: "2026-01-01T00:00:00Z" }))).not.toContain("warning lint.scheduleWindow");
    expect(keys([], trigger({ type: "appEvent", event: "launched", app: " " }))).toContain("warning lint.triggerNoApp");
    expect(keys([], trigger({ type: "notification", app: "" }))).toContain("warning lint.triggerNoApp");
    expect(keys([], trigger({ type: "hotkey", hotkey: { key: "F6", modifiers: [] }, scope: "app" }))).toContain("warning lint.triggerNoApp");
    expect(keys([], trigger({ type: "hotkey", hotkey: { key: "F6", modifiers: [] }, scope: "global" }))).not.toContain("warning lint.triggerNoApp");
    expect(keys([], trigger({ type: "appEvent", event: "launched", app: "a.exe" }))).not.toContain("warning lint.triggerNoApp");
  });

  it("names a repeated variable once", () => {
    const v = (name: string) => ({ name, type: "string" as const });
    const dup = lintFlow(mk([], { variables: [v("a"), v("b"), v("a"), v("a")] })).filter((i) => i.key === "lint.duplicateVar");
    expect(dup).toEqual([{ severity: "warning", key: "lint.duplicateVar", params: { name: "a" } }]);
    expect(keys([], { variables: [v("a"), v("A")] })).not.toContain("warning lint.duplicateVar");
  });

  it("window move / resize without a rectangle, a blank app, a flow not chosen yet", () => {
    const win = (op: string, rect?: unknown) => ({ id: "w", type: "window", op, match: { title: "x" }, rect });
    expect(keys([win("move")])).toContain("error lint.windowNoRect");
    expect(keys([win("resize")])).toContain("error lint.windowNoRect");
    expect(keys([win("focus")])).toEqual([]);
    expect(keys([win("move", { x: 0, y: 0, w: 10, h: 10 })])).toEqual([]);
    expect(keys([{ ...win("move"), disabled: true }, win("focus")].map((s, i) => ({ ...s, id: `w${i}` })))).toEqual([]);
    expect(keys([{ id: "l", type: "launchApp", app: "  " }])).toContain("error lint.launchNoApp");
    const run = [{ id: "r", type: "runFlow", flowId: "f_unset" }];
    expect(keys(run)).toEqual(["error lint.flowUnset"]);
    expect(keys(run, {}, { knownFlowIds: ["other"] })).toEqual(["error lint.flowUnset"]);
    expect(keys([{ id: "r", type: "runFlow", flowId: "f_gone" }], {}, { knownFlowIds: [] })).toEqual(["error lint.unknownFlow"]);
  });
});

describe("explain: durations", () => {
  it("rounds before splitting into units (no 60s)", () => {
    const line = (ms: number) => explainFlowEn(mk([{ id: "w", type: "wait", ms }])).split("\n")[1]!.trim();
    expect(line(119_990)).toBe("Wait 2m");
    expect(line(59_999)).toBe("Wait 1m");
    expect(line(3_599_900)).toBe("Wait 1h");
    expect(line(59_900)).toBe("Wait 59.9s");
    expect(line(90_000)).toBe("Wait 1m 30s");
  });
});

describe("input profiles: time windows", () => {
  const at = (from: string, to: string, days: number[], date: Date) => {
    const now = "2026-01-01T00:00:00.000Z";
    const p = InputProfileSchema.parse({ id: "p", name: "p", layers: [{ id: "base", name: "Base" }], rules: [{ kind: "time", from, to, days }], createdAt: now, updatedAt: now });
    return resolveActiveProfile([p], { date }) !== undefined;
  };
  it("an overnight window belongs to the day it starts on", () => {
    const fri = [5];
    expect(at("22:00", "06:00", fri, new Date(2026, 0, 2, 23, 0))).toBe(true); // Friday night
    expect(at("22:00", "06:00", fri, new Date(2026, 0, 3, 5, 59))).toBe(true); // Saturday morning
    expect(at("22:00", "06:00", fri, new Date(2026, 0, 3, 6, 0))).toBe(false);
    expect(at("22:00", "06:00", fri, new Date(2026, 0, 2, 3, 0))).toBe(false); // Friday morning: Thursday's night
    expect(at("22:00", "06:00", [6], new Date(2026, 0, 4, 1, 0))).toBe(true); // Saturday night into Sunday
  });
  it("equal times cover the whole day", () => {
    expect(at("00:00", "00:00", [5], new Date(2026, 0, 2, 12, 0))).toBe(true);
    expect(at("00:00", "00:00", [5], new Date(2026, 0, 3, 12, 0))).toBe(false);
  });
});

describe("engine: the interval of an Easy flow is from click to click", () => {
  const went = async (over: Partial<Flow>, step: Record<string, unknown> = {}) => {
    const clock = createVirtualClock(0);
    const backend = new SandboxBackend();
    const at: number[] = [];
    const real = backend.perform.bind(backend);
    // A click that takes 70 ms (the drawn one of the canvas, a gesture on Android).
    backend.perform = async (a, s) => {
      at.push(clock.now());
      clock.advance(70 + ((step.holdMs as number) ?? 0));
      return real(a, s);
    };
    const click = { id: "c", type: "click", target: { kind: "point", x: 1, y: 1, space: "screen" }, button: "left", clicks: 1, holdMs: 0, modifiers: [], ...step };
    const flow = mk([{ id: "l", type: "loop", mode: "count", count: 3, body: [click, { id: "w", type: "wait", ms: 250, jitterMs: 0 }] }], over);
    const r = await new FlowRun(flow, backend, { clock, skipCountdown: true }).start();
    expect(r.status).toBe("completed");
    return at;
  };
  it("takes what the click took off the wait", async () => expect(await went({ mode: "easy" })).toEqual([0, 250, 500]));
  it("but not the time a button is held on purpose", async () => expect(await went({ mode: "easy" }, { holdMs: 1000 })).toEqual([0, 1250, 2500]));
  it("variation switched on with nothing in it changes nothing", async () => expect(await went({ mode: "easy", humanize: { offsetPx: 0, delayMs: 0 } } as Partial<Flow>)).toEqual([0, 250, 500]));
  it("a wait in a Pro flow is a step of its own", async () => expect(await went({ mode: "pro" })).toEqual([0, 320, 640]));
  it("the time a text from a variable is typed in is not taken off either", async () => {
    const clock = createVirtualClock(0);
    const backend = new SandboxBackend();
    const at: number[] = [];
    backend.perform = async (a) => {
      at.push(clock.now());
      if (a.type === "type") clock.advance(a.text.length * a.perCharDelayMs + 20);
    };
    const flow = mk([{ id: "l", type: "loop", mode: "count", count: 2, body: [{ id: "t", type: "type", text: "{{v}}", perCharDelayMs: 50 }, { id: "w", type: "wait", ms: 500, jitterMs: 0 }] }], { mode: "easy", variables: [{ name: "v", type: "string", initial: "x".repeat(100) }] as Flow["variables"] });
    await new FlowRun(flow, backend, { clock, skipCountdown: true }).start();
    expect(at).toEqual([0, 5500]);
  });
  it("a click slower than the interval is followed by the next at once", async () => expect(await went({ mode: "easy" }, { clicks: 2, holdMs: 0 })).toEqual([0, 250, 500]));
});

describe("explain: loops that run for a time", () => {
  it("says for how long, and nothing of the clock inside", () => {
    const flow = applyEasy(createFlow({ name: "t" }), { ...defaultEasyModel("click"), repeat: { mode: "duration", ms: 7_200_000 } });
    const text = String(explainFlowEn(flow));
    expect(text).toMatch(/Repeat for 2 ?h/);
    expect(text).not.toMatch(/now\(\)|__easyStart/);
  });
});

describe("1.5.6", () => {
  it("setting the clock during a run neither ends it nor makes its duration negative", async () => {
    for (const shift of [2 * 3_600_000, -2 * 3_600_000]) {
      const real = Date.now;
      const r = new FlowRun(mk([{ id: "w", type: "wait", ms: 60, jitterMs: 0 }, { id: "x", type: "wait", ms: 60, jitterMs: 0 }]), new SandboxBackend(), { skipCountdown: true });
      const done = r.start();
      await new Promise((res) => setTimeout(res, 20));
      Date.now = () => real() + shift;
      try {
        const result = await done;
        expect(result.status).toBe("completed");
        expect(result.durationMs).toBeGreaterThan(50);
        expect(result.durationMs).toBeLessThan(5000);
      } finally {
        Date.now = real;
      }
    }
  });
  it("a cron line that cannot be read is among the problems of the flow", () => {
    const keys = (cron: string) => lintFlow({ ...createFlow({ name: "t" }), trigger: { type: "schedule", cron } }).map((l) => l.key);
    expect(keys("61 * * * *")).toContain("lint.cronInvalid");
    expect(keys("0 9 * * 1-5")).not.toContain("lint.cronInvalid");
  });
  it("a file written by hand needs no dates", async () => {
    const { createdAt: _c, updatedAt: _u, ...f } = createFlow({ name: "By hand" });
    const r = await importFlow(JSON.stringify(f));
    expect(r.ok).toBe(true);
    expect(Date.parse(r.flow!.createdAt)).toBeGreaterThan(0);
  });
});
