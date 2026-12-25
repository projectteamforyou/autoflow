/** Finding a step in a long flow, and folding everything at once. Shown from ten steps on. */
import { useEffect, useMemo, useRef, useState } from "react";
import { describeStep, walkSteps, type Step } from "@autoflow/core";
import { Icon } from "../../components/Icon";
import { formatNumber, tp, useLocale, useT } from "../../i18n";
import { isContainer } from "../../lib/steps";
import { openModalCount } from "../../lib/modalStack";

export const FINDER_FROM = 10;

/** What was typed into a step: the values, not the names of its fields. */
function values(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (typeof v === "number") return [String(v)];
  return v && typeof v === "object" ? Object.values(v).flatMap(values) : [];
}

export function FlowFinder({ steps, onGo, onFold }: { steps: Step[]; onGo: (id: string) => void; onFold: (fold: boolean) => void }) {
  const t = useT();
  const locale = useLocale();
  const [q, setQ] = useState("");
  const [at, setAt] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const { index, containers } = useMemo(() => {
    const index: { id: string; text: string }[] = [];
    let containers = 0;
    walkSteps(steps, (s) => {
      if (isContainer(s)) containers++;
      // The name, what the step says it does, and every value typed into it (not those of the steps inside).
      const { body: _b, then: _t, else: _e, catch: _c, type: _y, id, ...own } = s as Step & Record<string, unknown>;
      index.push({ id, text: `${t(`step.${s.type}`)}\n${tp(describeStep(s))}\n${values(own).join("\n")}`.toLowerCase() });
    });
    return { index, containers };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steps, locale]);
  const needle = q.trim().toLowerCase();
  const hits = useMemo(() => (needle ? index.filter((x) => x.text.includes(needle)).map((x) => x.id) : []), [index, needle]);
  const go = (n: number) => {
    if (!hits.length) return;
    const next = (n + hits.length) % hits.length;
    setAt(next);
    onGo(hits[next]!);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || typeof e.key !== "string" || e.key.toLowerCase() !== "f" || openModalCount() > 0) return;
      e.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="flow-finder" role="search" aria-label={t("editor.find")}>
      <div className="input-group">
        <Icon name="Search" size={15} />
        <input
          ref={input}
          className="input"
          value={q}
          placeholder={t("editor.find")}
          aria-label={t("editor.find")}
          title="Ctrl+F"
          onChange={(e) => {
            setQ(e.target.value);
            setAt(-1);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              go(e.shiftKey ? (at < 0 ? -1 : at - 1) : at + 1);
            } else if (e.key === "Escape") {
              setQ("");
              e.currentTarget.blur();
            }
          }}
        />
      </div>
      {needle && (
        <>
          <span className="small muted" role="status">{hits.length ? `${at < 0 ? "" : `${formatNumber(at + 1)} / `}${formatNumber(hits.length)}` : t("common.noResults")}</span>
          <button type="button" className="btn ghost icon sm" disabled={!hits.length} onClick={() => go(at < 0 ? -1 : at - 1)} aria-label={t("editor.findPrev")} title={t("editor.findPrev")}><Icon name="ArrowUp" size={14} /></button>
          <button type="button" className="btn ghost icon sm" disabled={!hits.length} onClick={() => go(at + 1)} aria-label={t("editor.findNext")} title={t("editor.findNext")}><Icon name="ArrowDown" size={14} /></button>
        </>
      )}
      {containers > 1 && !needle && (
        <>
          <button type="button" className="btn ghost sm" onClick={() => onFold(true)}>{t("editor.foldAll")}</button>
          <button type="button" className="btn ghost sm" onClick={() => onFold(false)}>{t("editor.unfoldAll")}</button>
        </>
      )}
    </div>
  );
}
