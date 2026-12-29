import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { MAX_TOTAL_STEPS, STEP_CAPABILITIES, countSteps, describeStep, describeTrigger, findStep, walkSteps, type Flow, type LintIssue, type Step } from "@autoflow/core";
import { Icon } from "../../components/Icon";
import { STEP_BY_TYPE, STEP_CATEGORIES, STEP_META, ancestorsOf, childLists, cloneWithNewIds, countNested, insertStep, isContainer, locate, moveStep, placeBeside, removeStep, siblingRange, siblingsAt, stepMatches, unwrapStep, updateStep, visibleStepIds, wrapStep, wrapSteps, type Location, type Slot, type WrapKind } from "../../lib/steps";
import { copyStep, readCopiedSteps } from "../../lib/stepClipboard";
import type { PartialMode } from "../../lib/partialRun";
import { getLocale, tp, useT } from "../../i18n";
import { hasNativeBridge, platform } from "../../platform";
import { Recorder } from "../../components/Recorder";
import { Modal } from "../../components/ui";
import { saveRecording, type Recorded } from "../../lib/recording";
import { useStore } from "../../lib/store";
import { StepForm } from "./StepForm";
import { FlowSettings } from "./FlowSettings";
import { FINDER_FROM, FlowFinder } from "./FlowFinder";
import { isTypingTarget } from "./Shortcuts";
import { isImeKey } from "../../lib/ime";
import { openModalCount } from "../../lib/modalStack";
import { useBackCloses } from "../../lib/back";
import { tableStep } from "../../lib/table";

const DND_NEW = "application/x-autoflow-new";
const UNDO_TOAST_MS = 8000;
const DND_MOVE = "application/x-autoflow-move";

export function ProEditor({ flow, onChange, lint, onRunPartial, onShortcuts, revealStep }: { flow: Flow; onChange: (f: Flow) => void; lint: LintIssue[]; onRunPartial: (stepId: string, mode: PartialMode) => void; onShortcuts: () => void; /** Step to select and reveal (deep link `?step=`); unknown ids are ignored. */ revealStep?: string | null }) {
  const t = useT();
  const [selected, choose] = useState<string | null>(() => views.get(flow.id)?.selected ?? null);
  // Shift: from here to the selected step, in one list.
  const [anchor, setAnchor] = useState<string | null>(null);
  const setSelected = (id: string | null) => {
    setAnchor(null);
    choose(id);
  };
  const extendTo = (id: string) => {
    setAnchor(anchor ?? (selected === "__flow" ? null : selected));
    choose(id);
  };
  const [q, setQ] = useState("");
  // Collapsed if / loop / forEach / try containers: a view preference of this session only.
  // Groups persist theirs in the schema's `collapsed` field instead.
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const activeStep = useStore((s) => (s.active && s.active.flowId === flow.id ? s.active.stepId : undefined));
  const setSteps = (steps: Step[]) => void (steps !== flow.steps && onChange({ ...flow, steps }));
  const sel = selected ? findStep(flow.steps, selected) : undefined;
  // The selected step is gone (undo of an add, a restored version, applied JSON): drop the selection. On a phone the
  // settings sheet otherwise stayed open over the steps, now showing the flow's settings.
  const gone = selected !== null && selected !== "__flow" && !sel;
  useEffect(() => {
    if (gone) setSelected(null);
  }, [gone]);
  // On a phone the settings of a step are a sheet over the steps: Back closes it.
  useBackCloses(selected !== null, () => {
    // Asked now: a tablet may have been turned since the step was chosen.
    if (typeof matchMedia !== "function" || !matchMedia("(max-width: 900px)").matches) return false;
    setSelected(null);
  });
  /** Two or more steps at once, or empty. */
  const picked = useMemo<ReadonlySet<string>>(() => {
    const ids = anchor && selected && anchor !== selected ? siblingRange(flow.steps, anchor, selected) : [];
    return ids.length > 1 ? new Set(ids) : NONE;
  }, [flow.steps, anchor, selected]);
  const flowRef = useRef(flow);
  flowRef.current = flow;
  // The "Step deleted · Undo" toast outlives this editor (other flow, Easy mode, another page).
  const mounted = useRef(true);
  const undoToast = useRef<(() => void) | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      undoToast.current?.();
    };
  }, []);
  const canvasRef = useRef<HTMLDivElement>(null);
  // Back from "Practice" at the place that was being worked on.
  const nowSelected = useRef(selected);
  nowSelected.current = selected;
  useLayoutEffect(() => {
    const area = canvasRef.current;
    if (area) area.scrollTop = views.get(flow.id)?.top ?? 0;
    return () => {
      const wide = typeof matchMedia !== "function" || !matchMedia("(max-width: 900px)").matches;
      views.clear();
      views.set(flow.id, { selected: wide ? nowSelected.current : null, top: area?.scrollTop ?? 0 });
    };
  }, [flow.id]);

  const isCollapsed = (s: Step) => (s.type === "group" ? !!s.collapsed : folded.has(s.id));
  const toggleCollapse = (s: Step) => {
    if (s.type === "group") return setSteps(updateStep(flow.steps, s.id, (x) => ({ ...x, collapsed: !s.collapsed || undefined }) as Step));
    setFolded((cur) => {
      const next = new Set(cur);
      if (!next.delete(s.id)) next.add(s.id);
      return next;
    });
  };
  /** Selects a step that may sit inside collapsed containers (lint list): opens every ancestor first. */
  const reveal = (id: string) => {
    const closed = ancestorsOf(flow.steps, id).filter(isCollapsed);
    if (closed.some((a) => a.type !== "group")) setFolded((cur) => new Set([...cur].filter((x) => !closed.some((a) => a.id === x))));
    setSelected(id);
    const groups = closed.filter((a) => a.type === "group");
    if (groups.length) setSteps(groups.reduce((steps, g) => updateStep(steps, g.id, (x) => ({ ...x, collapsed: undefined }) as Step), flow.steps));
  };

  /** Folds or opens every container. Groups keep theirs in the flow, the others in this session. */
  const foldAll = (fold: boolean) => {
    const ids = new Set<string>();
    let steps = flow.steps;
    walkSteps(flow.steps, (s) => {
      if (!isContainer(s)) return;
      if (s.type !== "group") ids.add(s.id);
      else if (!!s.collapsed !== fold) steps = updateStep(steps, s.id, (x) => ({ ...x, collapsed: fold || undefined }) as Step);
    });
    setFolded(fold ? ids : new Set());
    setSteps(steps);
  };

  // Deep link: once per flow + step, so later edits (or collapsing it again) do not re-select it.
  const revealedLink = useRef<string | null>(null);
  useEffect(() => {
    const key = revealStep ? `${flow.id}:${revealStep}` : null;
    if (!revealStep || !key || revealedLink.current === key) return;
    // The settings of the flow itself: where a recording is told to repeat.
    if (revealStep === "__flow") {
      revealedLink.current = key;
      return setSelected("__flow");
    }
    if (!findStep(flow.steps, revealStep)) return;
    revealedLink.current = key;
    reveal(revealStep);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealStep, flow.id]);

  const nodeOf = (id: string) => [...(canvasRef.current?.querySelectorAll<HTMLElement>("[data-step-id]") ?? [])].find((el) => el.dataset.stepId === id);
  // Keep the selection (arrow keys, lint click) and the step a run is executing in view.
  // A running step inside a collapsed container has no node: nothing scrolls, nothing is forced open.
  useEffect(() => {
    if (selected) nodeOf(selected)?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  useEffect(() => {
    if (activeStep) nodeOf(activeStep)?.scrollIntoView?.({ block: "nearest" });
  }, [activeStep]);

  const focusStep = (id: string) => {
    const node = nodeOf(id);
    (node?.querySelector<HTMLElement>(".node-main") ?? node)?.focus?.({ preventScroll: true });
  };
  // After adding or deleting a step the focused element is gone and keyboard users were back at the top of the page:
  // go on at the new step, or at the one before the deleted one.
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    const id = focusNext.current;
    focusNext.current = null;
    if (!id || (document.activeElement && document.activeElement !== document.body && !document.activeElement.closest(".canvas-area [data-step-id]"))) return;
    const node = nodeOf(id);
    (node?.querySelector<HTMLElement>(".node-main") ?? node)?.focus?.({ preventScroll: true });
  });

  /** Removes a step and offers Undo (re-inserts it at its old location in whatever the flow is by then). */
  const remove = (id: string) => {
    const loc = locate(flow.steps, id);
    const { steps, removed } = removeStep(flow.steps, id);
    if (selected === id) setSelected(null);
    // A stale id (the step is already gone): nothing to remove, so no edit and no undo entry either.
    if (!removed || !loc) return;
    const order = visibleStepIds(flow.steps, isCollapsed);
    focusNext.current = order[order.indexOf(id) - 1] ?? "__flow";
    setSteps(steps);
    const flowId = flow.id;
    undoToast.current?.();
    useStore.getState().toast("info", t("editor.stepDeleted"), {
      label: t("common.undo"),
      run: () => {
        const cur = flowRef.current;
        // The toast is sticky, so by now the editor may show another flow or be closed — and the step
        // may be back already (Ctrl+Z). Inserting it a second time would give the flow duplicate step
        // ids, which the store refuses to load.
        if (!mounted.current || cur.id !== flowId || !canReinsert(cur.steps, removed)) return;
        // The container it came from may be gone by now (deleted, undone): put it back at the end of the
        // flow rather than nowhere.
        const parentThere = loc.parentId === null || locate(cur.steps, loc.parentId) !== null;
        onChange({ ...cur, steps: insertStep(cur.steps, parentThere ? loc : { parentId: null, slot: loc.slot, index: cur.steps.length }, removed) });
        setSelected(removed.id);
      },
    });
    // The toast lies over the top bar's buttons (Run among them) and a toast with a button never leaves by itself:
    // take it away after a while, with the next one, and with this editor (its Undo cannot work after that).
    // Ctrl+Z still brings the step back.
    const toastId = useStore.getState().toasts.at(-1)?.id;
    if (toastId === undefined) return;
    const close = () => {
      clearTimeout(timer);
      undoToast.current = null;
      useStore.getState().dismissToast(toastId);
    };
    const timer = setTimeout(close, UNDO_TOAST_MS);
    undoToast.current = close;
  };
  // Another step: its form starts at the top, wherever the one before was scrolled to.
  const inspector = useRef<HTMLElement>(null);
  useEffect(() => void inspector.current?.scrollTo?.(0, 0), [selected]);
  const lintBefore = useRef(new Map<string, LintIssue[]>());
  const lintBy = useMemo(() => {
    const m = new Map<string, LintIssue[]>();
    for (const l of lint) if (l.stepId) m.set(l.stepId, [...(m.get(l.stepId) ?? []), l]);
    // The same findings as before keep their array, so that only steps whose findings changed are drawn again.
    for (const [id, issues] of m) {
      const old = lintBefore.current.get(id);
      if (old && JSON.stringify(old) === JSON.stringify(issues)) m.set(id, old);
    }
    lintBefore.current = m;
    return m;
  }, [lint]);

  const afterSelected = (): Location => {
    // After an empty "Repeat" or "If" was added, the next step belongs in it.
    if (sel && isContainer(sel) && childLists(sel).every((l) => !l.length)) return { parentId: sel.id, slot: sel.type === "if" ? "then" : "body", index: 0 };
    return sel ? afterLoc(flow.steps, sel.id) : { parentId: null, slot: "steps", index: flow.steps.length };
  };
  const add = (type: Step["type"], loc?: Location) => {
    // "Repeat" picked while a recording (or another group) is selected means that one. It used to add an empty loop.
    if (type === "loop" && !loc && sel?.type === "group" && sel.body.length) return wrap(sel.id, "loop");
    const step = STEP_BY_TYPE[type].create();
    setSteps(insertStep(flow.steps, loc ?? afterSelected(), step));
    setSelected(step.id);
    focusNext.current = step.id;
  };

  const toggleFlag = (id: string, flag: "disabled" | "breakpoint") => setSteps(updateStep(flow.steps, id, (s) => ({ ...s, [flag]: !s[flag] || undefined }) as Step));
  /** Moves a step one place among its siblings (Alt+arrows and the inspector's buttons). */
  const move = (id: string, dir: -1 | 1) => {
    const to = placeBeside(flow.steps, id, dir, isCollapsed);
    if (!to) return;
    setSteps(moveStep(flow.steps, id, to));
    focusNext.current = id;
  };
  const duplicate = (s: Step) => setSteps(insertStep(flow.steps, afterLoc(flow.steps, s.id), cloneWithNewIds(s)));
  const wrap = (id: string, kind: WrapKind) => {
    const r = wrapStep(flow.steps, id, kind);
    if (!r.wrapperId) return;
    setSteps(r.steps);
    setSelected(r.wrapperId);
  };
  /** Where a recording goes; undefined: no recorder. */
  const [recordAt, setRecordAt] = useState<Location | undefined>();
  const insertRecording = async (rec: Recorded, leaving: boolean) => {
    const at = recordAt;
    setRecordAt(undefined);
    const now = flowRef.current;
    // Closed meanwhile, or more than one flow holds: it is kept as a flow of its own.
    if (leaving || !at || (at.parentId !== null && !findStep(now.steps, at.parentId)) || countSteps(now.steps) + countSteps(rec.steps) + 1 > MAX_TOTAL_STEPS) {
      const f = await saveRecording(rec);
      if (f) useStore.getState().toast("info", t("canvas.recordingSaved", { name: f.name }));
      return;
    }
    const group = { ...STEP_BY_TYPE.group.create(), name: t("record.group", { time: new Intl.DateTimeFormat(getLocale(), { timeStyle: "short" }).format(new Date()) }).slice(0, 80), body: rec.steps } as Step;
    onChange({ ...now, steps: insertStep(now.steps, at, group), limits: { ...now.limits, maxDurationMs: rec.runLimit(now.limits.maxDurationMs) }, ...(rec.screen.onMissingDisplay && !now.onMissingDisplay ? { onMissingDisplay: rec.screen.onMissingDisplay } : {}) });
    setSelected(group.id);
    focusNext.current = group.id;
  };
  const paste = (loc?: Location) => {
    const clip = readCopiedSteps();
    if (!clip) return false;
    // Fresh ids every time: the same step can be pasted repeatedly and into the flow it came from.
    const fresh = clip.map(cloneWithNewIds);
    const at = loc ?? afterSelected();
    setSteps(fresh.reduce((all, s, i) => insertStep(all, { ...at, index: at.index + i }, s), flow.steps));
    setSelected(fresh.at(-1)!.id);
    focusNext.current = fresh.at(-1)!.id;
    return true;
  };
  /** Copies these steps; `cut` also takes them away. */
  const copy = (steps: Step[], cut: boolean) => {
    copyStep(steps.length === 1 ? steps[0]! : steps);
    if (cut) {
      setSteps(steps.reduce((all, s) => removeStep(all, s.id).steps, flow.steps));
      setSelected(null);
    }
    useStore.getState().toast("info", steps.length > 1 ? t(cut ? "editor.cutN" : "editor.copiedN", { n: steps.length }) : t(cut ? "editor.stepCut" : "editor.stepCopied"));
  };
  const many = picked.size ? [...picked].map((id) => findStep(flow.steps, id)!) : [];
  const removeMany = () => {
    setSteps(many.reduce((all, s) => removeStep(all, s.id).steps, flow.steps));
    setSelected(null);
    useStore.getState().toast("info", t("editor.deletedN", { n: many.length }));
  };
  const toggleMany = () => {
    const off = many.some((s) => !s.disabled);
    setSteps(many.reduce((all, s) => updateStep(all, s.id, (x) => ({ ...x, disabled: off || undefined }) as Step), flow.steps));
  };
  const wrapMany = (kind: WrapKind) => {
    const r = wrapSteps(flow.steps, [...picked], kind);
    if (!r.wrapperId) return;
    setSteps(r.steps);
    setSelected(r.wrapperId);
  };
  const duplicateMany = () => {
    const at = afterLoc(flow.steps, many.at(-1)!.id);
    setSteps(many.reduce((all, s, i) => insertStep(all, { ...at, index: at.index + i }, cloneWithNewIds(s)), flow.steps));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      // Not while typing, and not from inside a dialog or the add-step menu (Delete there must not remove a step).
      // Nor behind any open dialog, wherever the focus happens to be.
      if (isTypingTarget(el) || el.tagName === "SELECT" || el.closest?.(".modal, .quick-add") || openModalCount() > 0) return;
      const mod = e.ctrlKey || e.metaKey;
      if (typeof e.key !== "string") return;
      const k = e.key.toLowerCase();
      if (mod && k === "v") {
        // Works without a selection too (appends), so a step copied in another flow can go into an empty one.
        if (paste()) e.preventDefault();
        return;
      }
      if (picked.size) {
        const act = e.key === "Delete" || e.key === "Backspace" ? removeMany : mod && k === "c" ? () => copy(many, false) : mod && k === "x" ? () => copy(many, true) : mod && k === "d" ? duplicateMany : mod && (e.key === "/" || e.code === "Slash") ? toggleMany : null;
        if (act) {
          e.preventDefault();
          return act();
        }
      }
      // The step the keyboard is on, not the one last clicked: Tab to the next step and Delete took the wrong one.
      const focused = el.closest?.<HTMLElement>(".canvas-area [data-step-id]")?.dataset.stepId;
      const on = focused ?? selected;
      if (!on) return;
      const step = findStep(flow.steps, on);
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        if (step) remove(on);
      } else if (mod && k === "d") {
        e.preventDefault();
        if (step) duplicate(step);
      } else if (mod && k === "c") {
        // Text selected on the page (a description, a lint message): Ctrl+C is the browser's copy, not "copy step".
        if (step && !window.getSelection?.()?.toString()) copy([step], false);
      } else if (mod && k === "x") {
        if (!step || window.getSelection?.()?.toString()) return;
        e.preventDefault();
        copy([step], true);
      } else if (mod && (e.key === "/" || e.code === "Slash")) {
        e.preventDefault();
        if (step) toggleFlag(step.id, "disabled");
      } else if (e.key === "F9" && !mod && !e.altKey) {
        e.preventDefault();
        if (step) toggleFlag(step.id, "breakpoint");
      } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        if (!picked.size) move(on, e.key === "ArrowUp" ? -1 : 1);
      } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !mod && e.shiftKey) {
        if (el.closest?.(".inspector") || !step) return;
        e.preventDefault();
        const loc = locate(flow.steps, picked.size ? selected! : on)!;
        const next = siblingsAt(flow.steps, loc)[loc.index + (e.key === "ArrowUp" ? -1 : 1)];
        if (!next) return;
        if (!picked.size && on !== selected) setAnchor(on);
        else setAnchor(anchor ?? on);
        choose(next.id);
        focusStep(next.id);
      } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !mod) {
        // Plain arrows walk the visible nodes (trigger first). Inside the inspector they keep scrolling it.
        if (el.closest?.(".inspector")) return;
        const order = ["__flow", ...visibleStepIds(flow.steps, isCollapsed)];
        const at = order.indexOf(on);
        const next = at < 0 ? undefined : order[at + (e.key === "ArrowUp" ? -1 : 1)];
        e.preventDefault();
        if (next) {
          setSelected(next);
          // The keyboard goes along: Enter and Delete are for the step that is marked, and a screen reader says it.
          if (focused) focusStep(next);
        }
      } else if (e.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // What the step list calls. One object for the life of the editor: a new one on every keystroke redrew all 500 steps.
  const latest = useRef({ add, remove, toggleFlag, toggleCollapse, setSteps, paste, setSelected, extendTo, setRecordAt });
  useLayoutEffect(() => void (latest.current = { add, remove, toggleFlag, toggleCollapse, setSteps, paste, setSelected, extendTo, setRecordAt }));
  const actions = useMemo<ListActions>(() => ({
    onAdd: (type, loc) => latest.current.add(type, loc),
    onMoveTo: (id, loc) => latest.current.setSteps(moveStep(flowRef.current.steps, id, loc)),
    onDelete: (id) => latest.current.remove(id),
    onToggleCollapse: (s) => latest.current.toggleCollapse(s),
    onToggleDisabled: (id) => latest.current.toggleFlag(id, "disabled"),
    onPaste: (loc) => void latest.current.paste(loc),
    onRecord: (loc) => latest.current.setRecordAt(loc),
    onDropAt: (id, where, data) => {
      const loc = locate(flowRef.current.steps, id);
      const s = findStep(flowRef.current.steps, id);
      if (!loc || !s) return;
      const to: Location = where === "in" ? { parentId: id, slot: s.type === "if" ? "then" : "body", index: 0 } : { ...loc, index: where === "before" ? loc.index : loc.index + 1 };
      if (data.type) latest.current.add(data.type, to);
      else if (data.id && data.id !== id) latest.current.setSteps(moveStep(flowRef.current.steps, data.id, to));
    },
    setSelected: (id, extend) => (extend && id ? latest.current.extendTo(id) : latest.current.setSelected(id)),
  }), []);

  const total = useMemo(() => flow.steps.reduce((n, s) => n + 1 + countNested(s), 0), [flow.steps]);
  const filtered = STEP_META.filter((m) => stepMatches(m, q, [t(`step.${m.type}`), t(`step.${m.type}.desc`)]));

  return (
    <div className={`editor${selected ? " sheet-open" : ""}`}>
      {recordAt && (
        <Modal title={t("record.here")} icon="Radio" onClose={() => setRecordAt(undefined)}>
          <Recorder bare onDone={insertRecording} />
        </Modal>
      )}
      <aside className="palette" aria-label={t("editor.palette")}>
        <div className="input-group">
          <Icon name="Search" size={15} />
          <input className="input" placeholder={t("editor.searchSteps")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("editor.searchSteps")} />
        </div>
        {filtered.length === 0 && <p className="small muted" role="status">{t("common.noResults")}</p>}
        {STEP_CATEGORIES.map((cat) => {
          const items = filtered.filter((m) => m.category === cat);
          if (!items.length) return null;
          return (
            <div key={cat}>
              <h2 className="h4">{t(`stepcat.${cat}`)}</h2>
              {items.map((m) => {
                const cap = STEP_CAPABILITIES[m.type][platform];
                return (
                  <button
                    key={m.type}
                    className={`palette-item${cap.support === "unsupported" ? " unsupported" : ""}`}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData(DND_NEW, m.type)}
                    onClick={() => add(m.type)}
                    title={cap.noteKey ? t(cap.noteKey) : undefined}
                  >
                    <span className="ic" style={{ color: m.color }}>
                      <Icon name={m.icon} size={16} />
                    </span>
                    <span className="grow" style={{ minWidth: 0 }}>
                      <b>{t(`step.${m.type}`)}</b>
                      <small>{t(`step.${m.type}.desc`)}</small>
                      {/* Under the text, not beside it: a long badge (e.g. Korean) beside it squeezed the name to one letter per line. */}
                      {cap.support !== "supported" && cap.noteKey !== "cap.sandbox" && <span className={`badge cap-badge ${cap.support === "unsupported" ? "err" : "warn"}`}>{t(`cap.${cap.support}`)}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </aside>

      <div className="canvas-area" ref={canvasRef} onClick={(e) => e.target === e.currentTarget && setSelected(null)}>
        {total >= FINDER_FROM && <FlowFinder steps={flow.steps} onGo={reveal} onFold={foldAll} />}
        <div className="flow-col">
          <div
            className={`node trigger${selected === "__flow" ? " selected" : ""}`}
            data-step-id="__flow"
            role="button"
            tabIndex={0}
            aria-pressed={selected === "__flow"}
            aria-label={`${t("editor.trigger")}: ${tp(describeTrigger(flow.trigger))}`}
            onClick={() => setSelected("__flow")}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              setSelected("__flow");
            }}
          >
            <span className="ic" style={{ background: "var(--af-gradient)" }}>
              <Icon name="Zap" size={16} />
            </span>
            <div className="grow">
              <div className="title">{t("editor.trigger")}</div>
              <div className="desc">{tp(describeTrigger(flow.trigger))}</div>
            </div>
            <span className="badge">{t("editor.settings")}</span>
          </div>
          <StepList steps={flow.steps} parentId={null} slot="steps" actions={actions} picked={picked} selected={selected} activeStep={activeStep} lintBy={lintBy} folded={folded} />
          <div className="connector" />
          <div className="node end">{t("editor.end")}</div>
          {lint.length > 0 && (
            <div className="card" style={{ marginTop: 24 }}>
              <h2 className="h3" style={{ marginBottom: 10 }}><Icon name="Bug" size={15} /> {t("editor.problems", { n: lint.length })}</h2>
              <div className="lint-list">
                {lint.map((l, i) => {
                  const body = (
                    <>
                      <span className={`badge ${l.severity === "error" ? "err" : l.severity === "warning" ? "warn" : "primary"}`}>{t(`lint.sev.${l.severity}`)}</span>
                      <span>{t(l.key, l.params as Record<string, string | number>)}</span>
                    </>
                  );
                  // A real button when it leads to a step (keyboard reachable); flow-level findings are plain text.
                  return l.stepId ? (
                    <button key={i} type="button" className={`lint-item ${l.severity}`} onClick={() => reveal(l.stepId!)}>{body}</button>
                  ) : (
                    <div key={i} className={`lint-item ${l.severity}`} style={{ cursor: "default" }}>{body}</div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* On phones the inspector is a bottom sheet that opens only while something is selected (see app.css). */}
      <aside ref={inspector} className={`inspector${selected ? " open" : ""}`} aria-label={t("editor.inspector")}>
        {many.length > 0 ? (
          <div className="stack">
            <div className="row between">
              <h2 className="h3" role="status">{t("editor.nPicked", { n: many.length })}</h2>
              <button className="btn ghost icon sm" onClick={() => setSelected(null)} aria-label={t("common.close")}><Icon name="X" size={16} /></button>
            </div>
            <div className="row wrap">
              <button className="btn sm" onClick={() => copy(many, false)}><Icon name="Clipboard" size={14} /> {t("editor.copy")}</button>
              <button className="btn sm" onClick={() => copy(many, true)}><Icon name="Scissors" size={14} /> {t("editor.cut")}</button>
              <button className="btn sm" onClick={duplicateMany}><Icon name="Copy" size={14} /> {t("flows.duplicate")}</button>
              <button className="btn sm" onClick={toggleMany}><Icon name={many.some((s) => !s.disabled) ? "EyeOff" : "Eye"} size={14} /> {t(many.some((s) => !s.disabled) ? "editor.disable" : "editor.enable")}</button>
              <button className="btn sm danger" onClick={removeMany}><Icon name="Trash2" size={14} /> {t("common.delete")}</button>
            </div>
            <div className="row wrap" role="group" aria-label={t("editor.wrapIn")}>
              <span className="label">{t("editor.wrapIn")}</span>
              {(["group", "loop", "try"] as const).map((kind) => <button key={kind} className="btn sm" onClick={() => wrapMany(kind)}><Icon name={STEP_BY_TYPE[kind].icon} size={14} /> {t(`step.${kind}`)}</button>)}
            </div>
          </div>
        ) : selected === "__flow" || !sel ? (
          <>
            <div className="inspector-head">
              <b>{t("editor.settings")}</b>
              <button className="btn ghost icon sm" onClick={() => setSelected(null)} aria-label={t("common.close")}><Icon name="X" size={16} /></button>
            </div>
            <FlowSettings flow={flow} onChange={onChange} />
          </>
        ) : (
          <StepForm
            key={sel.id}
            step={sel}
            flow={flow}
            issues={lintBy.get(sel.id) ?? []}
            onChange={(s) => setSteps(updateStep(flow.steps, sel.id, () => s))}
            onDelete={() => remove(sel.id)}
            onDuplicate={() => duplicate(sel)}
            onClose={() => setSelected(null)}
            onMove={(dir) => move(sel.id, dir)}
            position={{ first: !placeBeside(flow.steps, sel.id, -1, isCollapsed), last: !placeBeside(flow.steps, sel.id, 1, isCollapsed) }}
            onWrap={(kind) => wrap(sel.id, kind)}
            onUnwrap={(sel.type === "loop" || sel.type === "forEach" || sel.type === "group" || sel.type === "try") && childLists(sel)[0]!.length ? () => { setSteps(unwrapStep(flow.steps, sel.id)); setSelected(null); } : undefined}
            onCopy={(cut) => copy([sel], cut)}
            onRun={(mode) => onRunPartial(sel.id, mode)}
            onFlow={onChange}
            onShortcuts={onShortcuts}
          />
        )}
      </aside>
    </div>
  );
}

/** False when `step` (or anything nested in it) has an id that is already in `root`: re-inserting it would duplicate ids. */
export function canReinsert(root: Step[], step: Step): boolean {
  if (findStep(root, step.id)) return false;
  return childLists(step).every((list) => list.every((c) => canReinsert(root, c)));
}

function afterLoc(root: Step[], id: string): Location {
  const loc = locate(root, id);
  return loc ? { ...loc, index: loc.index + 1 } : { parentId: null, slot: "steps", index: root.length };
}

interface ListActions {
  onAdd: (type: Step["type"], loc: Location) => void;
  onMoveTo: (id: string, loc: Location) => void;
  onDelete: (id: string) => void;
  onToggleCollapse: (s: Step) => void;
  onToggleDisabled: (id: string) => void;
  onPaste: (loc: Location) => void;
  onRecord: (loc: Location) => void;
  /** A step (or a new one from the palette) let go on another step's card. */
  onDropAt: (id: string, where: DropSide, data: { type?: Step["type"]; id?: string }) => void;
  setSelected: (id: string | null, extend?: boolean) => void;
}
type DropSide = "before" | "in" | "after";
const NONE: ReadonlySet<string> = new Set();
/** The place in the flow last left (to practise it, say). */
const views = new Map<string, { selected: string | null; top: number }>();

/** What a step and the steps inside it are drawn from. `actions` never changes. */
interface NodeProps {
  actions: ListActions;
  selected: string | null;
  picked: ReadonlySet<string>;
  activeStep?: string;
  lintBy: Map<string, LintIssue[]>;
  folded: ReadonlySet<string>;
}

interface ListProps extends NodeProps {
  steps: Step[];
  parentId: string | null;
  slot: Slot;
}

/** Nothing this step (or one inside it) shows has changed. Steps are never edited in place, so the same object is the same step. */
function sameNode(a: NodeProps & { step: Step }, b: NodeProps & { step: Step }): boolean {
  if (a.step !== b.step || a.actions !== b.actions) return false;
  if (a.selected === b.selected && a.picked === b.picked && a.activeStep === b.activeStep && a.lintBy === b.lintBy && a.folded === b.folded) return true;
  const same = (s: Step): boolean =>
    (a.selected === s.id) === (b.selected === s.id) &&
    a.picked.has(s.id) === b.picked.has(s.id) &&
    (a.activeStep === s.id) === (b.activeStep === s.id) &&
    a.lintBy.get(s.id) === b.lintBy.get(s.id) &&
    a.folded.has(s.id) === b.folded.has(s.id) &&
    childLists(s).every((list) => list.every(same));
  return same(a.step);
}

function StepList(p: ListProps) {
  const t = useT();
  if (p.steps.length === 0 && p.parentId !== null) {
    return <DropZone actions={p.actions} parentId={p.parentId} slot={p.slot} index={0} empty label={t("editor.dropHere")} />;
  }
  const { steps, parentId, slot, ...node } = p;
  const zone = { actions: p.actions, parentId, slot };
  return (
    <>
      {steps.map((s, i) => (
        <div key={s.id} style={{ display: "contents" }}>
          <DropZone {...zone} index={i} />
          {s.type === "wait" && !s.label ? <WaitPill step={s} {...node} /> : <StepNode step={s} {...node} />}
        </div>
      ))}
      <DropZone {...zone} index={steps.length} />
    </>
  );
}

const DropZone = memo(function DropZone({ actions, parentId, slot, index, empty, label }: { actions: ListActions; parentId: string | null; slot: Slot; index: number; empty?: boolean; label?: string }) {
  const { onAdd } = actions;
  const t = useT();
  const [over, setOver] = useState(false);
  const loc: Location = { parentId, slot, index };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const n = e.dataTransfer.getData(DND_NEW);
    const m = e.dataTransfer.getData(DND_MOVE);
    if (n) onAdd(n as Step["type"], loc);
    else if (m) actions.onMoveTo(m, loc);
  };
  const handlers = {
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      setOver(true);
    },
    onDragLeave: () => setOver(false),
    onDrop,
  };
  const [menu, setMenu] = useState(false);
  const plus = useRef<HTMLButtonElement>(null);
  if (empty) {
    return (
      <div
        className={`drop-empty${over ? " drop" : ""}`}
        {...handlers}
        role="button"
        tabIndex={0}
        aria-label={t("editor.addStep")}
        onClick={() => setMenu(true)}
        onKeyDown={(e) => {
          // Only the zone itself: keys typed in the open menu's search box bubble up through here.
          if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          setMenu(true);
        }}
      >
        {label}
        {menu && <QuickAdd onRecord={() => { actions.onRecord(loc); setMenu(false); }} onPaste={() => { actions.onPaste(loc); setMenu(false); }} onPick={(ty) => { onAdd(ty, loc); setMenu(false); }} onClose={() => setMenu(false)} />}
      </div>
    );
  }
  return (
    <div className={`connector${over ? " drop" : ""}`} {...handlers} style={{ position: "relative" }}>
      <button ref={plus} className="add" onClick={() => setMenu((v) => !v)} aria-label={t("editor.addStep")} aria-expanded={menu}>
        <Icon name="Plus" size={14} />
      </button>
      {menu && <QuickAdd onRecord={() => { actions.onRecord(loc); setMenu(false); }} onPaste={() => { actions.onPaste(loc); setMenu(false); }} onPick={(ty) => { onAdd(ty, loc); setMenu(false); }} onClose={(byKey) => { setMenu(false); if (byKey) plus.current?.focus(); }} />}
    </div>
  );
});

const QUICK_TYPES: Step["type"][] = ["click", "key", "type", "wait", "if", "loop", "setVar", "notify", "drag", "scroll", "launchApp", "stop"];

/**
 * Add-step menu of a connector. On phones the palette is hidden, so this is the only way to add a
 * step there: a search box and the whole catalogue (the 12 everyday types first, then by category).
 */
function QuickAdd({ onPick, onPaste, onRecord, onClose }: { onPick: (t: Step["type"]) => void; onPaste: () => void; onRecord: () => void; onClose: (byKey?: boolean) => void }) {
  const t = useT();
  const [q, setQ] = useState("");
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose(true);
    const c = () => onClose();
    window.addEventListener("keydown", h);
    const timer = setTimeout(() => window.addEventListener("click", c), 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", h);
      window.removeEventListener("click", c);
    };
  }, [onClose]);
  const needle = q.trim().toLowerCase();
  const matches = (m: (typeof STEP_META)[number]) => stepMatches(m, q, [t(`step.${m.type}`), t(`step.${m.type}.desc`)]);
  const sections: { key: string; title?: string; items: typeof STEP_META }[] = [
    // While searching, the shortlist would only repeat the category results.
    ...(needle ? [] : [{ key: "quick", items: QUICK_TYPES.map((ty) => STEP_BY_TYPE[ty]) }]),
    ...STEP_CATEGORIES.map((cat) => ({ key: cat, title: t(`stepcat.${cat}`), items: STEP_META.filter((m) => m.category === cat && matches(m)) })),
  ].filter((s) => s.items.length > 0);
  const first = sections[0]?.items[0];
  // A touch keyboard covering half the screen right away gets in the way; with a real keyboard, type to filter.
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const box = useRef<HTMLDivElement>(null);
  const [copied] = useState(() => readCopiedSteps()?.length ?? 0);
  useBackCloses(true, () => onClose());
  // At the end of a flow the menu opened below the screen, and "+" looked dead on a phone.
  useEffect(() => void box.current?.scrollIntoView?.({ block: "nearest" }), []);
  return (
    <div ref={box} className="card quick-add" role="dialog" aria-label={t("editor.addStep")} onClick={(e) => e.stopPropagation()}>
      <div className="input-group">
        <Icon name="Search" size={15} />
        <input
          className="input"
          autoFocus={!coarse}
          placeholder={t("editor.searchSteps")}
          aria-label={t("editor.searchSteps")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // Enter that confirms an IME composition (Korean, Japanese…) must not pick a step.
            if (isImeKey(e)) return;
            if (e.key !== "Enter" || !first) return;
            e.preventDefault();
            onPick(first.type);
          }}
        />
      </div>
      <div className="quick-add-list">
        {!needle && hasNativeBridge && <button type="button" className="btn sm" style={{ marginBottom: 8, marginInlineEnd: 8 }} onClick={onRecord}><Icon name="Radio" size={14} /> {t("record.here")}</button>}
        {!needle && copied > 0 && <button type="button" className="btn sm" style={{ marginBottom: 8 }} onClick={onPaste}><Icon name="Clipboard" size={14} /> {copied > 1 ? t("editor.pasteN", { n: copied }) : t("editor.paste")}</button>}
        {sections.map((s) => (
          <div key={s.key}>
            {s.title && <h3 className="h4">{s.title}</h3>}
            <div className="quick-add-grid">
              {s.items.map((m) => {
                const cap = STEP_CAPABILITIES[m.type][platform];
                return (
                  <button key={m.type} type="button" className={`palette-item${cap.support === "unsupported" ? " unsupported" : ""}`} onClick={() => onPick(m.type)} title={t(`step.${m.type}.desc`)}>
                    <span className="ic" style={{ color: m.color }}>
                      <Icon name={m.icon} size={14} />
                    </span>
                    <b>{t(`step.${m.type}`)}</b>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        {sections.length === 0 && <p className="small muted">{t("common.noResults")}</p>}
      </div>
    </div>
  );
}

const WaitPill = memo(function WaitPill({ step, ...p }: NodeProps & { step: Step }) {
  useT(); // drawn again when the language changes
  return (
      <div className="connector" style={{ height: "auto", padding: "2px 0" }}>
        <button
          className={`wait-pill${p.selected === step.id || p.picked.has(step.id) ? " selected" : ""}`}
          data-step-id={step.id}
          aria-pressed={p.selected === step.id}
          onClick={(e) => p.actions.setSelected(step.id, e.shiftKey)}
          draggable
          onDragStart={(e) => e.dataTransfer.setData(DND_MOVE, step.id)}
          style={{ opacity: step.disabled ? 0.5 : 1, borderColor: p.activeStep === step.id ? "var(--af-accent)" : undefined }}
        >
          {step.breakpoint && <span aria-hidden="true" style={{ color: "var(--af-danger)" }}>●</span>}
          <Icon name="Hourglass" size={12} /> {tp(describeStep(step))}
        </button>
      </div>
  );
}, sameNode);

const StepNode = memo(function StepNode({ step, ...p }: NodeProps & { step: Step }) {
  const t = useT();
  const meta = STEP_BY_TYPE[step.type];
  const [side, setSide] = useState<DropSide | null>(null);
  /** Which part of the card the pointer is over: the upper half, the lower one, or (a container) into it. */
  const sideOf = (e: DragEvent): DropSide => {
    const r = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return isContainer(step) ? (y < 0.35 ? "before" : "in") : y < 0.5 ? "before" : "after";
  };
  const issues = p.lintBy.get(step.id) ?? [];
  const hasError = issues.some((i) => i.severity === "error");
  const cap = STEP_CAPABILITIES[step.type][platform];
  const cls = ["node", (p.selected === step.id || p.picked.has(step.id)) && "selected", side && `drop-${side}`, p.activeStep === step.id && "running", step.disabled && "disabled", hasError && "error"].filter(Boolean).join(" ");
  const children: { slot: Slot; label: string; list: Step[] }[] =
    step.type === "if"
      ? [{ slot: "then", label: t("editor.then"), list: step.then }, { slot: "else", label: t("editor.else"), list: step.else }]
      : step.type === "try"
        ? [{ slot: "body", label: t("editor.try"), list: step.body }, { slot: "catch", label: t("editor.catch"), list: step.catch }]
        : step.type === "loop" || step.type === "forEach" || step.type === "group"
          ? [{ slot: "body", label: "", list: step.body }]
          : [];
  const container = isContainer(step);
  const collapsed = container && (step.type === "group" ? !!step.collapsed : p.folded.has(step.id));
  const title = step.label ?? t(`step.${step.type}`);
  // `split(row, "\t")[2]` told nobody that it is the third column of their table.
  const cell = tableStep(step);
  const desc = !cell ? tp(describeStep(step)) : "columns" in cell ? t("editor.table.columns", { names: cell.columns.join(", ") }) : `${step.type === "setVar" && !step.label ? `${step.name} · ` : ""}${t("table.column", { n: cell.column })}`;
  // A real error is not hidden behind a remark that comes before it.
  const first = issues.find((i) => i.severity === "error") ?? issues[0];
  return (
    <div>
      <div
        className={cls}
        data-step-id={step.id}
        onClick={(e) => {
          e.stopPropagation();
          p.actions.setSelected(step.id, e.shiftKey);
        }}
        onMouseDown={(e) => e.shiftKey && e.preventDefault()}
        onDragOver={(e) => {
          if (![DND_NEW, DND_MOVE].some((k) => e.dataTransfer.types.includes(k))) return;
          e.preventDefault();
          setSide(sideOf(e));
        }}
        onDragLeave={() => setSide(null)}
        onDrop={(e) => {
          e.preventDefault();
          setSide(null);
          p.actions.onDropAt(step.id, sideOf(e), { type: (e.dataTransfer.getData(DND_NEW) || undefined) as Step["type"] | undefined, id: e.dataTransfer.getData(DND_MOVE) || undefined });
        }}
        draggable
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.setData(DND_MOVE, step.id);
        }}
      >
        {container && (
          <button
            className="btn ghost icon sm fold"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t("editor.expand") : t("editor.collapse")}
            title={collapsed ? t("editor.expand") : t("editor.collapse")}
            onClick={(e) => { e.stopPropagation(); p.actions.onToggleCollapse(step); }}
          >
            <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={14} />
          </button>
        )}
        {/* The step itself is a button beside its tool buttons, not around them: buttons inside a button are not
            announced by screen readers. A click anywhere on the card still selects it (handler above). */}
        <div
          className="node-main"
          role="button"
          aria-pressed={p.selected === step.id}
          aria-label={`${title}: ${desc}${step.disabled ? ` (${t("editor.disabledStep")})` : ""}`}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            p.actions.setSelected(step.id);
          }}
        >
          <span className="ic" style={{ background: meta.color }}>
            <Icon name={meta.icon} size={16} />
          </span>
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="title row" style={{ gap: 6 }}>
              {title}
              {collapsed && <span className="badge" style={{ height: 18 }}>{countNested(step) === 1 ? t("editor.oneStep") : t("editor.nSteps", { n: countNested(step) })}</span>}
              {step.breakpoint && <span className="badge err" style={{ height: 18 }}>●</span>}
              {step.onError && step.onError.strategy !== "stop" && <span className="badge" style={{ height: 18 }}>{t(`onError.${step.onError.strategy}`)}</span>}
              {cap.support !== "supported" && cap.noteKey !== "cap.sandbox" && <span className={`badge ${cap.support === "unsupported" ? "err" : "warn"}`} style={{ height: 18 }} title={cap.noteKey ? t(cap.noteKey) : undefined}>{t(`cap.${cap.support}`)}</span>}
            </div>
            <div className="desc">{desc}</div>
            {first && <div className={`small ${hasError ? "err-ink" : "warn-ink"}`} style={{ marginTop: 4 }}>{t(first.key, first.params as Record<string, string | number>)}</div>}
          </div>
        </div>
        <div className="tools">
          {/* The icon shows what the button does: an open eye brings a skipped step back, a crossed one skips it. */}
          <button className="btn ghost icon sm" title={step.disabled ? t("editor.enable") : t("editor.disable")} aria-label={step.disabled ? t("editor.enable") : t("editor.disable")} onClick={(e) => { e.stopPropagation(); p.actions.onToggleDisabled(step.id); }}>
            <Icon name={step.disabled ? "Eye" : "EyeOff"} size={14} />
          </button>
          <button className="btn ghost icon sm" title={t("common.delete")} aria-label={t("common.delete")} onClick={(e) => { e.stopPropagation(); p.actions.onDelete(step.id); }}>
            <Icon name="Trash2" size={14} />
          </button>
        </div>
      </div>
      {!collapsed && children.map((c) => (
        <div key={c.slot} className="container-body">
          {c.label && <div className="container-label">{c.label}</div>}
          <StepList {...p} steps={c.list} parentId={step.id} slot={c.slot} />
        </div>
      ))}
    </div>
  );
}, sameNode);
