import { platform } from "../platform";
import { makeShortcut } from "../lib/quick";
import { useDeferredValue, useMemo, useRef, useState, type DragEvent, useEffect } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { clip } from "../lib/clip";
import { decodeShareCode, importFlow, newId, walkSteps, type Flow } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Empty, FlowIcon, Modal, SafetyBadge, Seg, pickFiles } from "../components/ui";
import { TriggerBadge } from "../components/TriggerBadge";
import { TableEdit, tableLoops } from "./editor/TableButton";
import { FlowCard } from "./Home";
import { useStore } from "../lib/store";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { useGrowingList } from "../lib/growingList";
import { downloadBackup, exportToFile, importFileTooLarge, restoreBackupFile, shareLink, startFlow, toastRestored } from "../lib/actions";
import { blockImeSubmit } from "../lib/ime";
import { formatRelative, useLocale, useT } from "../i18n";
import { ImportMany, readImportFiles, type ImportFile } from "../components/ImportMany";
import { ImportReview } from "../components/ImportReview";
import { errorText } from "../lib/errorText";
import { toastUndo } from "../lib/undoToast";
import { dropFromTrash, readTrash, type Trashed } from "../lib/trash";

type Sort = "updated" | "name" | "created" | "lastRun";

/** Schema limits (packages/core FlowSchema): folder ≤ 120 chars, tag ≤ 32 chars, ≤ 20 tags per flow. */
const MAX_FOLDER = 120;
const MAX_TAG = 32;
const MAX_TAGS = 20;

/** View preferences in localStorage. This is the start-up page: storage that throws (blocked, private mode) must not break it. */
function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return allowed.includes(v as T) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* the choice lasts for this visit only */
  }
}

/** Everything the search box matches, lower-cased: name, description, tags, folder, step labels and typed text. */
function haystack(f: Flow): string {
  const parts = [f.name, f.description, f.folder ?? "", ...f.tags];
  walkSteps(f.steps, (s) => {
    if (s.label) parts.push(s.label);
    if (s.type === "type") parts.push(s.text);
  });
  return parts.join("\n").toLowerCase();
}

/** Search text of each visit to this page (history entry). */
const searches = new Map<string, string>();
/** Its filter and tag, likewise. */
const filters = new Map<string, { filter: "all" | "favorites" | "easy" | "pro"; tag: string | null }>();

export function Library() {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const flows = useStore((s) => s.flows);
  const runs = useStore((s) => s.runs);
  const delMany = useStore((s) => s.deleteFlows);
  const saveMany = useStore((s) => s.saveFlows);
  const dup = useStore((s) => s.duplicateFlow);
  const saveFlow = useStore((s) => s.saveFlow);
  const toast = useStore((s) => s.toast);
  const { key: visit } = useLocation();
  const [q, setQ] = useState(() => searches.get(visit) ?? "");
  // Back from a flow shows the search that led to it. Kept per history entry, outside the address: writing it there
  // re-rendered the whole page with every key.
  useEffect(() => void searches.set(visit, q), [visit, q]);
  const [filter, setFilter] = useState<"all" | "favorites" | "easy" | "pro">(() => filters.get(visit)?.filter ?? "all");
  const [view, setView] = useState<"grid" | "list">(() => readPref("af.libView", ["grid", "list"], "grid"));
  const [sort, setSort] = useState<Sort>(() => readPref<Sort>("af.libSort", ["updated", "name", "created", "lastRun"], "updated"));
  const [tagSet, setTag] = useState<string | null>(() => filters.get(visit)?.tag ?? null);
  useEffect(() => void filters.set(visit, { filter, tag: tagSet }), [visit, filter, tagSet]);
  const [many, setMany] = useState<ImportFile[] | null>(null);
  const [pending, setPending] = useState<Awaited<ReturnType<typeof importFlow>> | null>(null);
  // The folder filter lives in the URL (#/flows?folder=Work) so the command palette can link to a folder.
  // No parameter = all flows; an empty value = flows without a folder.
  const [params, setParams] = useSearchParams();
  const folder = params.get("folder");
  const setFolder = (f: string | null) => setParams(f === null ? {} : { folder: f }, { replace: true });
  /** null = not in selection mode. */
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [trash, setTrash] = useState<Trashed[] | null>(null);
  const [moving, setMoving] = useState<Flow[] | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  // "Step 2" comes before "Step 10".
  const byName = useMemo(() => new Intl.Collator(locale, { numeric: true }).compare, [locale]);
  const tags = useMemo(() => [...new Set(flows.flatMap((f) => f.tags))].sort(byName), [flows, byName]);
  // The last flow with this tag is gone, and the row of tags with it: nothing would be left to turn the filter off.
  const tag = tagSet !== null && tags.includes(tagSet) ? tagSet : null;
  const folderCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of flows) if (f.folder) m.set(f.folder, (m.get(f.folder) ?? 0) + 1);
    return m;
  }, [flows]);
  const folders = useMemo(() => [...folderCount.keys()].sort(byName), [folderCount, byName]);
  const unfiled = useMemo(() => flows.filter((f) => !f.folder).length, [flows]);
  const lastRun = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of runs) if (r.reason !== "missed" && (m.get(r.flowId) ?? 0) < r.startedAt) m.set(r.flowId, r.startedAt);
    return m;
  }, [runs]);
  // Built once per library change, not per keystroke: walking every step of every flow is the costly part.
  const texts = useMemo(() => new Map(flows.map((f) => [f.id, haystack(f)])), [flows]);
  // The box updates at once; the (possibly long) list follows when React has time (500+ flows: no typing lag).
  const query = useDeferredValue(q);
  const list = useMemo(() => {
    const needle = query.trim().toLowerCase().replace(/^#/, "");
    const out = flows.filter(
      (f) =>
        (filter === "all" || (filter === "favorites" ? f.favorite : f.mode === filter)) &&
        (folder === null || (f.folder ?? "") === folder) &&
        (!tag || f.tags.includes(tag)) &&
        (!needle || texts.get(f.id)!.includes(needle)),
    );
    // The store already orders by favorite + updatedAt; the other sorts are applied here.
    if (sort === "name") out.sort((a, b) => byName(a.name, b.name));
    else if (sort === "created") out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    else if (sort === "lastRun") out.sort((a, b) => (lastRun.get(b.id) ?? 0) - (lastRun.get(a.id) ?? 0)); // never-run flows last, in store order
    return out;
  }, [flows, texts, query, filter, folder, tag, sort, lastRun, byName]);
  // Only what is near the screen is drawn: 500 cards are 19,000 elements and seconds of work on a slow phone.
  const { shown, sentinel } = useGrowingList(list, `${view}|${query}|${filter}|${folder}|${tag}|${sort}`);
  const picked = useMemo(() => (selected ? flows.filter((f) => selected.has(f.id)) : []), [flows, selected]);

  /** Selected, but left out by the search or a filter. */
  const inList = useMemo(() => new Set(list.map((f) => f.id)), [list]);
  const hidden = picked.filter((f) => !inList.has(f.id)).length;

  const importFiles = async (files: File[]) => {
    if (files.length === 1) return importFile(files[0]!);
    if (files.length) setMany(await readImportFiles(files));
  };
  const importFile = async (file: File) => {
    // 2 MB for a single flow, 50 MB for a backup (decided from the first bytes, before the file is read).
    if (await importFileTooLarge(file)) return toast("error", t("import.tooLarge"));
    // Backup files contain several flows (and Keyforge profiles, settings).
    try {
      const r = await restoreBackupFile(file);
      if (r) return toastRestored(r);
      setPending(await importFlow(await file.text()));
    } catch (e) {
      return toast("error", errorText(e));
    }
  };

  const onImportFile = async () => {
    await importFiles(await pickFiles(".json,application/json"));
  };

  // "Import file" of the command palette.
  const wanted = params.has("import");
  useEffect(() => {
    if (!wanted) return;
    setParams({}, { replace: true });
    void onImportFile();
  }, [wanted]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Recently deleted" of the command palette.
  const wantsTrash = params.has("trash");
  useEffect(() => {
    if (!wantsTrash) return;
    setParams({}, { replace: true });
    void openTrash();
  }, [wantsTrash]); // eslint-disable-line react-hooks/exhaustive-deps

  // Dropping .json files anywhere on the page imports them. enter/leave fire for every child element, hence the depth counter.
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files");
  const onDragEnter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current++;
    setDragging(true);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const files = [...e.dataTransfer.files];
    if (files.length === 1 && !/\.json$/i.test(files[0]!.name) && files[0]!.type !== "application/json") return toast("error", t("import.err.json"));
    void importFiles(files);
  };

  /** Flows a bulk save could not store (the rest were saved). */
  const reportFailed = (failed: { name: string; issue: string }[]) => {
    if (failed.length) toast("error", t("import.someFailed", { n: failed.length, issue: `${failed[0]!.name}: ${failed[0]!.issue}` }));
  };

  /** The first few by name. */
  const names = (list: Flow[]) => list.slice(0, 5).map((f) => `“${f.name.trim() || t("flows.new")}”`).join(", ") + (list.length > 5 ? " …" : "");

  const removeMany = async (list: Flow[]) => {
    if (!list.length) return;
    const one = list.length === 1 ? list[0]! : null;
    // Flows that call a deleted flow through a "Run flow" step would fail later without saying why: name them now.
    const gone = new Set(list.map((f) => f.id));
    const callers = useStore.getState().flows.filter((f) => {
      if (gone.has(f.id)) return false;
      let calls = false;
      walkSteps(f.steps, (st) => {
        if (st.type === "runFlow" && gone.has(st.flowId)) calls = true;
      });
      return calls;
    });
    const asked = one ? t("flows.deleteBody", { name: one.name }) : t("flows.bulk.deleteBody");
    // Several: which ones, and that some are out of sight.
    const away = list.filter((f) => !inList.has(f.id)).length;
    const base = one ? asked : `${names(list)}\n\n${away ? `${t("flows.bulk.deleteHidden", { n: away })} ` : ""}${asked}`;
    const body = callers.length ? `${base} ${t("flows.deleteCallers", { names: names(callers) })}` : base;
    if (!(await confirmDialog({ title: one ? t("flows.deleteTitle") : t("flows.bulk.deleteTitle", { n: list.length }), body, tone: "danger", confirmLabel: t("common.delete") }))) return;
    // The focus was on the card that goes: it moves on to the one after it, not to the top of the page.
    const next = shown.slice(shown.findIndex((f) => gone.has(f.id)) + 1).find((f) => !gone.has(f.id)) ?? shown.filter((f) => !gone.has(f.id)).at(-1);
    await delMany(list.map((f) => f.id));
    if (next) requestAnimationFrame(() => document.activeElement === document.body && document.querySelector<HTMLElement>(`[data-flow-id="${CSS.escape(next.id)}"] :is(a, td button)`)?.focus());
    setSelected((s) => (s ? new Set([...s].filter((id) => !list.some((f) => f.id === id))) : s));
    // Undo re-saves the flows as they were (their version history is gone, as with a single delete).
    toastUndo("info", one ? t("flows.deleted") : t("flows.bulk.deleted", { n: list.length }), () => void saveMany(list, { snapshot: false }).then((r) => reportFailed(r.failed), (e) => toast("error", errorText(e))));
  };

  /** Undo of a change to many flows: made to the flows as they are by then. */
  const undoFor = (saved: Flow[], back: (now: Flow) => Flow) => () => {
    const ids = new Set(saved.map((f) => f.id));
    void saveMany(useStore.getState().flows.filter((f) => ids.has(f.id)).map(back), { snapshot: false }).then((r) => reportFailed(r.failed), (e) => toast("error", errorText(e)));
  };

  const openTrash = async () => setTrash(await readTrash());
  const bringBack = async (x: Trashed) => {
    // Its id may be taken again (undone, synced back): that one stays as it is, and another version comes back beside it.
    const there = useStore.getState().flows.find((f) => f.id === x.flow.id);
    if (!there) await saveFlow(x.flow, { snapshot: false });
    else if (JSON.stringify(there.steps) !== JSON.stringify(x.flow.steps)) await saveFlow({ ...x.flow, id: newId("f"), copyOf: there.id, revision: 0, trigger: { type: "manual" } }, { snapshot: false, created: true });
  };
  const restore = async (x: Trashed) => {
    try {
      await bringBack(x);
      setTrash(await dropFromTrash([x.flow.id]));
      toast("success", t("trash.restored", { name: x.flow.name.trim() || t("flows.new") }));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const restoreAll = async () => {
    const back: string[] = [];
    try {
      // The newest deletion last, so that it is on top of the list again.
      for (const x of [...(trash ?? [])].reverse()) {
        await bringBack(x);
        back.push(x.flow.id);
      }
      toast("success", t("trash.restoredAll", { n: back.length }));
    } catch (e) {
      toast("error", errorText(e));
    }
    setTrash(await dropFromTrash(back));
  };
  const dropOne = async (x: Trashed) => {
    if (await confirmDialog({ title: t("trash.dropOneTitle", { name: x.flow.name.trim() || t("flows.new") }), tone: "danger", confirmLabel: t("trash.empty") })) setTrash(await dropFromTrash([x.flow.id]));
  };

  const rename = async (f: Flow) => {
    const name = await promptDialog({ title: t("flows.rename"), input: { label: t("flows.col.name"), value: f.name }, confirmLabel: t("common.save") });
    const next = name && clip(name.trim(), 120);
    if (next && next !== f.name) await saveFlow({ ...f, name: next }, { snapshot: false });
  };

  const moveTo = async (list: Flow[], name: string | undefined) => {
    const target = name?.trim().slice(0, MAX_FOLDER) || undefined;
    const changed = list.filter((f) => (f.folder ?? undefined) !== target);
    const r = await saveMany(changed.map((f) => ({ ...f, folder: target })), { snapshot: false });
    setMoving(null);
    const n = r.saved.length;
    const was = new Map(list.map((f) => [f.id, f.folder]));
    if (n) toastUndo("success", target ? t("flows.folder.moved", { n, folder: target }) : t("flows.folder.cleared", { n }), undoFor(r.saved, (f) => ({ ...f, folder: was.get(f.id) })));
    reportFailed(r.failed);
  };

  const addTag = async (list: Flow[]) => {
    const raw = await promptDialog({ title: t("flows.bulk.tag"), input: { label: t("flows.bulk.tagLabel"), placeholder: tags[0] ?? "" }, confirmLabel: t("common.save") });
    const name = raw?.trim().replace(/^#+/, "").slice(0, MAX_TAG);
    if (!name) return;
    const changed = list.filter((f) => !f.tags.includes(name) && f.tags.length < MAX_TAGS);
    const r = await saveMany(changed.map((f) => ({ ...f, tags: [...f.tags, name] })), { snapshot: false });
    const full = list.filter((f) => !f.tags.includes(name) && f.tags.length >= MAX_TAGS);
    const tagged = t("flows.bulk.tagged", { n: r.saved.length, tag: name });
    if (r.saved.length) toastUndo("success", tagged, undoFor(r.saved, (f) => ({ ...f, tags: f.tags.filter((x) => x !== name) })));
    else if (!full.length) toast("success", tagged);
    if (full.length) toast("warning", t("flows.bulk.tagFull", { max: MAX_TAGS, names: names(full) }));
    reportFailed(r.failed);
  };

  const onImportCode = async () => {
    const code = await promptDialog({ title: t("import.codeTitle"), input: { label: t("import.codeLabel"), placeholder: "https://…#/import?code=…" } });
    if (!code) return;
    const read = (text: string) => decodeShareCode(/code=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? text.trim());
    const asIs = await read(code);
    // Mail programs break long links into lines, and people copy the quotes around them.
    const joined = asIs.ok ? asIs : await read(code.replace(/[\s"'<>“”‘’]+/g, ""));
    setPending(joined.ok ? joined : asIs);
  };

  const newFlow = () => navigate(useStore.getState().settings.defaultMode === "pro" ? "/new/pro" : "/new/click");
  const filtered = !!q || filter !== "all" || tag !== null || folder !== null;
  const showAll = () => {
    setQ("");
    setFilter("all");
    setTag(null);
    setFolder(null);
  };
  /** The flow whose table is being changed: for many that is all there is to do before a run. */
  const [tableId, setTableId] = useState<string | null>(null);
  const tableOfFlow = tableId ? flows.find((f) => f.id === tableId) : undefined;
  const tableLoop = tableOfFlow ? tableLoops(tableOfFlow)[0] : undefined;
  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s ?? []);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const allShown = list.length > 0 && list.every((f) => selected?.has(f.id));
  const menuFlow = menu ? flows.find((f) => f.id === menu) : undefined;
  const moreBtn = (f: Flow) => (
    <button className="btn ghost icon sm" title={t("flows.more")} aria-label={t("flows.more")} aria-haspopup="dialog" onClick={() => setMenu(f.id)}><Icon name="Ellipsis" size={14} /></button>
  );

  // The cards / rows are rebuilt only when what they show changes, not on every keystroke in the search box
  // (the deferred query catches up separately) or when a dialog opens: with 500 flows that was ~0.5 s per key.
  // Everything they call is stable (store actions, state setters) or reads its flow argument.
  const body = useMemo(
    () => (
      list.length === 0 ? (
        <div className="card">
          <Empty icon="Workflow" title={flows.length ? t("common.noResults") : t("flows.empty")} body={flows.length ? undefined : t("flows.emptyBody")} action={!flows.length ? (
            <div className="row wrap" style={{ justifyContent: "center" }}>
              <button className="btn primary" onClick={newFlow}><Icon name="Plus" size={16} /> {t("flows.new")}</button>
              <button className="btn" onClick={() => navigate("/atlas")}><Icon name="Map" size={16} /> {t("nav.atlas")}</button>
              <button className="btn" onClick={onImportFile}><Icon name="Upload" size={16} /> {t("import.file")}</button>
            </div>
          ) : filtered ? <button className="btn" onClick={showAll}>{t("flows.showAll")}</button> : undefined} />
        </div>
      ) : view === "grid" ? (
        <div className="grid auto">
          {shown.map((f) => (
            <FlowCard
              key={f.id}
              id={f.id}
              select={selected ? { checked: selected.has(f.id), onToggle: () => toggle(f.id) } : undefined}
              actions={
                <>
                  <button className="btn ghost icon sm" title={t("flows.duplicate")} aria-label={t("flows.duplicate")} onClick={() => void dup(f.id)}><Icon name="Copy" size={14} /></button>
                  {moreBtn(f)}
                </>
              }
            />
          ))}
        </div>
      ) : (
        <div className="card" style={{ padding: 0, overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                {selected && <td />}
                <th>{t("flows.col.name")}</th>
                <th>{t("editor.trigger")}</th>
                <th>{t("flows.col.mode")}</th>
                <th>{t("flows.col.safety")}</th>
                <th>{sort === "lastRun" ? t("flows.sort.lastRun") : t("flows.col.updated")}</th>
                <th><span className="sr-only">{t("table.actions")}</span></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((f) => (
                <tr key={f.id} data-flow-id={f.id} className={selected?.has(f.id) ? "selected" : undefined}>
                  {selected && <td style={{ width: 1 }}><input type="checkbox" className="check" checked={selected.has(f.id)} onChange={() => toggle(f.id)} aria-label={t("flows.select.one", { name: f.name })} /></td>}
                  <td>
                    <button className="row btn ghost" style={{ height: "auto", padding: 0 }} onClick={() => (selected ? toggle(f.id) : navigate(`/flows/${f.id}`))}>
                      <FlowIcon flow={f} size={30} />
                      <span className="truncate" style={{ maxWidth: 320 }}>{f.name.trim() || t("flows.new")}</span>
                    </button>
                    {f.folder && folder === null && <div className="small subtle row" style={{ gap: 4, marginTop: 2 }}><Icon name="Folder" size={12} /> <span className="truncate" style={{ maxWidth: 260 }}>{f.folder}</span></div>}
                  </td>
                  <td><TriggerBadge flow={f} /></td>
                  <td><span className="badge">{t(`mode.${f.mode}`)}</span></td>
                  <td><SafetyBadge flow={f} library={flows} /></td>
                  <td className="small muted">{sort === "lastRun" ? (lastRun.has(f.id) ? formatRelative(lastRun.get(f.id)!) : "—") : formatRelative(Date.parse(f.updatedAt))}</td>
                  <td>
                    <div className="row end">
                      <button className="btn sm primary" aria-label={t("flows.run")} onClick={() => void startFlow(f, navigate)}><Icon name="Play" size={14} /></button>
                      <button className="btn sm ghost" title={t("flows.rename")} aria-label={t("flows.rename")} onClick={() => void rename(f)}><Icon name="Pen" size={14} /></button>
                      <button className="btn sm ghost" title={t("flows.duplicate")} aria-label={t("flows.duplicate")} onClick={() => void dup(f.id)}><Icon name="Copy" size={14} /></button>
                      <button className="btn sm ghost" title={t("flows.share")} aria-label={t("flows.share")} onClick={() => void shareLink(f)}><Icon name="Share2" size={14} /></button>
                      <button className="btn sm ghost" title={t("flows.export")} aria-label={t("flows.export")} onClick={() => void exportToFile(f)}><Icon name="Download" size={14} /></button>
                      {moreBtn(f)}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [list.length, shown, selected, view, sort, folder, lastRun, flows, locale, navigate, filtered],
  );

  return (
    <Shell
      title={<h1>{t("nav.flows")}</h1>}
      actions={
        <div className="row">
          <button className="btn sm" onClick={onImportCode} title={t("import.code")} aria-label={t("import.code")}><Icon name="Link" size={15} /> <span className="wide-text">{t("import.code")}</span></button>
          <button className="btn sm" onClick={onImportFile} title={t("import.file")} aria-label={t("import.file")}><Icon name="Upload" size={15} /> <span className="wide-text">{t("import.file")}</span></button>
          <button className="btn sm primary" onClick={newFlow}><Icon name="Plus" size={15} /> {t("flows.new")}</button>
        </div>
      }
    >
      <div className={`page lib-drop${dragging ? " over" : ""}`} onDragEnter={onDragEnter} onDragOver={(e) => hasFiles(e) && e.preventDefault()} onDragLeave={onDragLeave} onDrop={onDrop}>
        {dragging && <div className="lib-drop-hint" aria-hidden="true"><Icon name="Upload" size={22} /> {t("flows.drop")}</div>}
        <div className="row wrap between">
          <div className="input-group" style={{ flex: "1 1 280px", maxWidth: 420 }}>
            <Icon name="Search" size={16} />
            <input className="input" placeholder={t("flows.searchAll")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("flows.searchAll")} />
          </div>
          <div className="row wrap lib-tools">
            <Seg value={filter} onChange={setFilter} label={t("flows.filter")} options={[{ value: "all", label: t("flows.all") }, { value: "favorites", label: t("flows.favorites"), icon: "Star" }, { value: "easy", label: t("mode.easy") }, { value: "pro", label: t("mode.pro") }]} />
            <Seg value={sort} onChange={(v) => { setSort(v); writePref("af.libSort", v); }} label={t("flows.sort")} options={[{ value: "updated", label: t("flows.sort.updated") }, { value: "name", label: t("flows.sort.name") }, { value: "created", label: t("flows.sort.created") }, { value: "lastRun", label: t("flows.sort.lastRun") }]} />
            <Seg value={view} onChange={(v) => { setView(v); writePref("af.libView", v); }} label={t("flows.view")} options={[{ value: "grid", label: "", icon: "LayoutGrid", name: t("flows.view.grid") }, { value: "list", label: "", icon: "ListOrdered", name: t("flows.view.list") }]} />
            <button className="btn sm ghost" aria-pressed={!!selected} onClick={() => setSelected(selected ? null : new Set())} disabled={!flows.length}><Icon name="ListChecks" size={15} /> {t("flows.select")}</button>
            <button className="btn sm ghost" onClick={() => downloadBackup()} disabled={!flows.length}><Icon name="Download" size={15} /> {t("flows.backup")}</button>
            <button className="btn sm ghost icon" onClick={() => void openTrash()} title={t("trash.title")} aria-label={t("trash.title")}><Icon name="Trash2" size={15} /></button>
          </div>
        </div>
        {(folders.length > 0 || folder !== null) && (
          <div className="row wrap lib-chips" role="group" aria-label={t("flows.folders")}>
            <Icon name="Folder" size={15} className="subtle" />
            <button className={`badge chip${folder === null ? " primary" : ""}`} aria-pressed={folder === null} onClick={() => setFolder(null)}>{t("flows.all")} · {flows.length}</button>
            {folders.map((x) => (
              <button key={x} className={`badge chip${folder === x ? " primary" : ""}`} aria-pressed={folder === x} onClick={() => setFolder(folder === x ? null : x)}><span className="truncate" style={{ maxWidth: 180 }}>{x}</span> · {folderCount.get(x) ?? 0}</button>
            ))}
            {unfiled > 0 && <button className={`badge chip${folder === "" ? " primary" : ""}`} aria-pressed={folder === ""} onClick={() => setFolder(folder === "" ? null : "")}>{t("flows.folder.none")} · {unfiled}</button>}
          </div>
        )}
        {tags.length > 0 && (
          <div className="row wrap lib-chips">
            <button className={`badge${tag === null ? " primary" : ""}`} onClick={() => setTag(null)} style={{ cursor: "pointer" }}>{t("flows.allTags")}</button>
            {tags.map((x) => (
              <button key={x} className={`badge${tag === x ? " primary" : ""}`} onClick={() => setTag(tag === x ? null : x)} style={{ cursor: "pointer" }}>#{x}</button>
            ))}
          </div>
        )}
        {selected && (
          <div className="bulk-bar" role="toolbar" aria-label={t("flows.select")}>
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" className="check" checked={allShown} onChange={() => setSelected((s) => (allShown ? new Set([...(s ?? [])].filter((id) => !inList.has(id))) : new Set([...(s ?? []), ...inList])))} />
              {t("flows.select.all")}
            </label>
            <b aria-live="polite">{hidden ? t("flows.select.hidden", { n: picked.length, hidden }) : t("flows.select.count", { n: picked.length })}</b>
            <span className="grow" />
            <button className="btn sm" disabled={!picked.length} onClick={() => setMoving(picked)}><Icon name="FolderInput" size={14} /> {t("flows.folder.move")}</button>
            <button className="btn sm" disabled={!picked.length} onClick={() => void addTag(picked)}><Icon name="Tag" size={14} /> {t("flows.bulk.tag")}</button>
            <button className="btn sm" disabled={!picked.length} onClick={() => downloadBackup(picked)}><Icon name="Download" size={14} /> {t("flows.bulk.export")}</button>
            <button className="btn sm danger" disabled={!picked.length} onClick={() => void removeMany(picked)}><Icon name="Trash2" size={14} /> {t("common.delete")}</button>
            <button className="btn sm ghost" onClick={() => setSelected(null)}>{t("flows.select.done")}</button>
          </div>
        )}
        {body}
        <div ref={sentinel} aria-hidden="true" style={{ height: 1 }} />
      </div>
      {many && <ImportMany files={many} onClose={() => setMany(null)} />}
      {pending && <ImportReview result={pending} onClose={() => setPending(null)} />}
      {menuFlow && (
        <FlowMenu
          flow={menuFlow}
          onClose={() => setMenu(null)}
          items={[
            { id: "run", icon: "Play", label: t("flows.run"), run: () => void startFlow(menuFlow, navigate) },
            ...(tableLoops(menuFlow).length === 1 ? [{ id: "table", icon: "Table", label: t("flows.table"), run: () => setTableId(menuFlow.id) }] : []),
            { id: "rename", icon: "Pen", label: t("flows.rename"), run: () => void rename(menuFlow) },
            { id: "duplicate", icon: "Copy", label: t("flows.duplicate"), run: () => void dup(menuFlow.id) },
            { id: "move", icon: "FolderInput", label: t("flows.folder.move"), run: () => setMoving([menuFlow]) },
            { id: "share", icon: "Share2", label: t("flows.share"), run: () => void shareLink(menuFlow) },
            { id: "export", icon: "Download", label: t("flows.export"), run: () => void exportToFile(menuFlow) },
            ...(platform === "web" ? [] : [{ id: "shortcut", icon: "ExternalLink", label: t(platform === "windows" ? "quick.desktop" : "quick.homeScreen"), run: () => void makeShortcut(menuFlow) }]),
            { id: "delete", icon: "Trash2", label: t("common.delete"), danger: true, run: () => void removeMany([menuFlow]) },
          ]}
        />
      )}
      {tableOfFlow && tableLoop && (
        <TableEdit
          step={tableLoop}
          flow={tableOfFlow}
          onClose={() => setTableId(null)}
          onFlow={(f) =>
            void saveFlow(f).then(
              () => toast("success", t("flows.tableChanged", { name: f.name }), { label: t("flows.run"), run: () => void startFlow(useStore.getState().flows.find((x) => x.id === f.id) ?? f, navigate) }),
              (e: unknown) => toast("error", errorText(e)),
            )
          }
        />
      )}
      {trash && (
        <Modal title={t("trash.title")} icon="Trash2" onClose={() => setTrash(null)} footer={trash.length ? <><button className="btn" onClick={() => void restoreAll()}><Icon name="RotateCcw" size={14} /> {t("trash.restoreAll")}</button><button className="btn danger" onClick={async () => { if (await confirmDialog({ title: t("trash.emptyTitle"), tone: "danger", confirmLabel: t("trash.empty") })) setTrash(await dropFromTrash()); }}>{t("trash.empty")}</button></> : undefined}>
          <p className="small muted">{trash.length ? t("trash.body") : t("trash.none")}</p>
          <div className="stack-xs">
            {trash.map((x) => (
              <div key={x.flow.id} className="row between">
                <div className="grow" style={{ minWidth: 0 }}><b className="truncate" style={{ display: "block" }}>{x.flow.name.trim() || t("flows.new")}</b><span className="small muted">{formatRelative(x.at)}</span></div>
                <button className="btn sm" onClick={() => void restore(x)}><Icon name="RotateCcw" size={14} /> {t("trash.restore")}</button>
                <button className="btn sm ghost icon" title={t("trash.dropOne", { name: x.flow.name.trim() || t("flows.new") })} aria-label={t("trash.dropOne", { name: x.flow.name.trim() || t("flows.new") })} onClick={() => void dropOne(x)}><Icon name="Trash2" size={14} /></button>
              </div>
            ))}
          </div>
        </Modal>
      )}
      {moving && <FolderPicker flows={moving} folders={folders} onPick={(name) => void moveTo(moving, name)} onClose={() => setMoving(null)} />}
    </Shell>
  );
}

/** "More" sheet of one flow: the same actions on grid cards and list rows (a sheet works with touch and keyboard alike). */
function FlowMenu({ flow, items, onClose }: { flow: Flow; items: { id: string; icon: string; label: string; danger?: boolean; run: () => void }[]; onClose: () => void }) {
  return (
    <Modal title={<span className="truncate" style={{ display: "block" }}>{flow.name}</span>} icon={flow.icon} onClose={onClose}>
      <div className="stack-xs">
        {items.map((it) => (
          // Close first: the action may open a dialog of its own. Keyed by id: labels are translations and may collide.
          <button key={it.id} className="nav-link" style={it.danger ? { color: "var(--af-danger)" } : undefined} onClick={() => { onClose(); it.run(); }}>
            <Icon name={it.icon} />
            {it.label}
          </button>
        ))}
      </div>
    </Modal>
  );
}

/** "Move to folder…": pick an existing folder, type a new name, or take the flows out of their folder. */
function FolderPicker({ flows, folders, onPick, onClose }: { flows: Flow[]; folders: string[]; onPick: (name: string | undefined) => void; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const current = flows.length === 1 ? flows[0]!.folder : undefined;
  return (
    <Modal title={t("flows.folder.move")} icon="FolderInput" onClose={onClose}>
      <div className="stack">
        <p className="small muted truncate">{flows.length === 1 ? flows[0]!.name : t("flows.select.count", { n: flows.length })}</p>
        <form className="input-group" onKeyDown={blockImeSubmit} onSubmit={(e) => { e.preventDefault(); if (name.trim()) onPick(name); }}>
          <input className="input" value={name} maxLength={MAX_FOLDER} onChange={(e) => setName(e.target.value)} placeholder={t("flows.folder.new")} aria-label={t("flows.folder.new")} />
          <button className="btn primary" disabled={!name.trim()}><Icon name="Plus" size={15} /> {t("flows.folder.create")}</button>
        </form>
        <div className="stack-xs" style={{ maxHeight: "40vh", overflowY: "auto" }}>
          {folders.map((x) => (
            <button key={x} className={`nav-link${x === current ? " active" : ""}`} onClick={() => onPick(x)}>
              <Icon name="Folder" />
              <span className="truncate">{x}</span>
            </button>
          ))}
          <button className={`nav-link${flows.length === 1 && !current ? " active" : ""}`} onClick={() => onPick(undefined)}>
            <Icon name="X" />
            {t("flows.folder.none")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
