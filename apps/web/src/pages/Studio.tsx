import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { create } from "zustand";
import { sha256Hex } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Field, Group, Seg, download } from "../components/ui";
import { useStore } from "../lib/store";
import { askText, generateImage, previewRequest, type ImageRequest } from "../lib/ai";
import { confirmDialog } from "../lib/dialog";
import { kv } from "../lib/db";
import { formatRelative, useT } from "../i18n";
import { errorText } from "../lib/errorText";

interface StudioItem {
  id: string;
  kind: "image" | "text";
  prompt: string;
  model: string;
  at: number;
  file?: string;
}

const BRIEFS = ["studio.brief.landing", "studio.brief.screens", "studio.brief.copy", "studio.brief.flowchart"] as const;

/** Studio: site/app planning and visual assets with the user's own AI provider. Nothing is published automatically. */
/** What was generated, outside the page: it takes a minute and costs money, so it survives a look at another page. */
const useStudio = create<{ preview: { url: string; blob: Blob; prompt: string } | null; text: string; busy: "image" | "text" | null; tab: "image" | "text" }>(() => ({ preview: null, text: "", busy: null, tab: "image" }));
/** The Studio page is on screen. */
let shown = false;

export function StudioPage() {
  const t = useT();
  const ai = useStore((s) => s.settings.ai);
  const toast = useStore((s) => s.toast);
  const [img, setImg] = useState<ImageRequest>({ prompt: "", size: "1536x1024", background: "auto", format: "webp", quality: "high" });
  const { preview, text, busy, tab } = useStudio();
  const setTab = (tab: "image" | "text") => useStudio.setState({ tab });
  const showStudio = () => ({ label: t("copilot.showDraft"), run: () => void (location.hash = "#/studio") });
  const setText = (text: string) => useStudio.setState({ text });
  const setBusy = (busy: "image" | "text" | null) => useStudio.setState({ busy });
  useEffect(() => {
    shown = true;
    return () => void (shown = false);
  }, []);
  const [brief, setBrief] = useState<(typeof BRIEFS)[number]>(BRIEFS[0]);
  const [idea, setIdea] = useState("");
  const [history, setHistory] = useState<StudioItem[]>([]);

  useEffect(() => void kv.get<StudioItem[]>("studio:history").then((h) => setHistory(h ?? [])), []);

  const remember = async (item: StudioItem) => {
    // From the storage: the page, and what it knew, may be gone by now.
    const next = [item, ...((await kv.get<StudioItem[]>("studio:history")) ?? [])].slice(0, 50);
    setHistory(next);
    await kv.set("studio:history", next);
  };

  const ok = async (prompt: string) => {
    const p = previewRequest(ai, prompt, ["copilot.inc.prompt"]);
    return confirmDialog({ title: t("copilot.sendTitle"), body: t("copilot.sendTo", { host: p.viaRelay ? `AutoFlow relay → ${p.host}` : p.host, model: tab === "image" ? ai.imageModel : p.model }), confirmLabel: t("copilot.send") });
  };

  const makeImage = async () => {
    if (!img.prompt.trim() || !(await ok(img.prompt))) return;
    setBusy("image");
    try {
      const blob = await generateImage(img);
      const old = useStudio.getState().preview;
      if (old) URL.revokeObjectURL(old.url);
      useStudio.setState({ preview: { url: URL.createObjectURL(blob), blob, prompt: img.prompt } });
      if (!shown) toast("success", t("studio.ready"), showStudio());
      await remember({ id: crypto.randomUUID(), kind: "image", prompt: img.prompt, model: ai.imageModel, at: Date.now() });
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const saveImage = async () => {
    if (!preview) return;
    // What it is, not what the format buttons say by now.
    const extension = /jpe?g/.test(preview.blob.type) ? "jpg" : /webp/.test(preview.blob.type) ? "webp" : /png/.test(preview.blob.type) ? "png" : img.format === "jpeg" ? "jpg" : img.format;
    const hash = (await sha256Hex(preview.prompt + Date.now())).slice(0, 8);
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
    download(`autoflow-studio-${stamp}-${hash}.${extension}`, preview.blob, preview.blob.type);
  };

  const makeText = async () => {
    const prompt = `${t(brief)}\n\n${idea}`;
    if (!idea.trim() || !(await ok(prompt))) return;
    setBusy("text");
    try {
      const out = await askText("You are a senior product designer and copywriter helping plan websites and apps. Produce structured, practical Markdown. Respect accessibility, privacy and honest marketing.", prompt);
      setText(out);
      if (!shown) toast("success", t("studio.ready"), showStudio());
      await remember({ id: crypto.randomUUID(), kind: "text", prompt: idea, model: ai.model, at: Date.now() });
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Shell title={<h2>{t("nav.studio")}</h2>}>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>{t("studio.title")}</h1>
            <p>{t("studio.sub")}</p>
          </div>
          <Seg value={tab} onChange={setTab} options={[{ value: "image", label: t("studio.images"), icon: "Image" }, { value: "text", label: t("studio.plans"), icon: "FileText" }]} />
        </div>
        {ai.provider === "none" && <div className="callout info small"><Icon name="Info" size={16} /> <span className="grow">{t("studio.setupFirst")}</span> <Link className="btn sm" to="/copilot">{t("studio.connect")}</Link></div>}
        {tab === "image" ? (
          <div className="grid cols-2" style={{ alignItems: "start" }}>
            <div className="card stack">
              <Field label={t("studio.prompt")}><textarea className="textarea" rows={5} value={img.prompt} onChange={(e) => setImg({ ...img, prompt: e.target.value })} placeholder={t("studio.promptPlaceholder")} maxLength={4000} /></Field>
              <Group label={t("studio.size")}><Seg value={img.size} onChange={(size) => setImg({ ...img, size })} options={[{ value: "1024x1024", label: "1:1" }, { value: "1536x1024", label: "3:2" }, { value: "1024x1536", label: "2:3" }]} /></Group>
              <Group label={t("studio.background")}><Seg value={img.background} onChange={(background) => setImg({ ...img, background, format: background === "transparent" && img.format === "jpeg" ? "png" : img.format })} options={[{ value: "auto", label: t("studio.bg.auto") }, { value: "transparent", label: t("studio.bg.transparent") }, { value: "opaque", label: t("studio.bg.opaque") }]} /></Group>
              <div className="grid cols-2">
                <Group label={t("studio.format")}><Seg value={img.format} onChange={(format) => setImg({ ...img, format, background: format === "jpeg" && img.background === "transparent" ? "auto" : img.background })} options={[{ value: "webp", label: "WebP" }, { value: "png", label: "PNG" }, { value: "jpeg", label: "JPG" }]} /></Group>
                <Group label={t("studio.quality")}><Seg value={img.quality} onChange={(quality) => setImg({ ...img, quality })} options={[{ value: "low", label: t("studio.q.low") }, { value: "medium", label: t("studio.q.medium") }, { value: "high", label: t("studio.q.high") }]} /></Group>
              </div>
              <div className="row end"><button className="btn primary" onClick={makeImage} disabled={!!busy || ai.provider !== "openai" || !img.prompt.trim()}><Icon name="Sparkles" size={15} /> {busy === "image" ? t("copilot.thinking") : t("studio.generate")}</button></div>
              {ai.provider !== "openai" && ai.provider !== "none" && <p className="hint">{t("studio.needsOpenai")}</p>}
            </div>
            <div className="card stack">
              {preview ? (
                <>
                  <img src={preview.url} alt={preview.prompt} style={{ width: "100%", borderRadius: 12, background: "repeating-conic-gradient(#8882 0 25%, transparent 0 50%) 0 0/20px 20px" }} />
                  <div className="row end"><button className="btn primary" onClick={saveImage}><Icon name="Download" size={15} /> {t("studio.save")}</button></div>
                  <p className="hint">{t("studio.reviewNote")}</p>
                </>
              ) : (
                <div className="empty"><div className="tile-icon"><Icon name="Image" size={26} /></div><p className="small">{t("studio.previewEmpty")}</p></div>
              )}
            </div>
          </div>
        ) : (
          <div className="grid cols-2" style={{ alignItems: "start" }}>
            <div className="card stack">
              <Field label={t("studio.briefType")}>
                <select className="select" value={brief} onChange={(e) => setBrief(e.target.value as (typeof BRIEFS)[number])}>
                  {BRIEFS.map((b) => <option key={b} value={b}>{t(`${b}.label`)}</option>)}
                </select>
              </Field>
              <Field label={t("studio.idea")}><textarea className="textarea" rows={6} value={idea} onChange={(e) => setIdea(e.target.value)} placeholder={t("studio.ideaPlaceholder")} maxLength={6000} /></Field>
              <div className="row end"><button className="btn primary" onClick={makeText} disabled={!!busy || ai.provider === "none" || !idea.trim()}><Icon name="Sparkles" size={15} /> {busy === "text" ? t("copilot.thinking") : t("studio.write")}</button></div>
            </div>
            <div className="card stack">
              {text ? (
                <>
                  <pre className="small" style={{ whiteSpace: "pre-wrap", margin: 0, fontFamily: "var(--af-font)" }}>{text}</pre>
                  <div className="row end">
                    <button className="btn sm" onClick={() => void navigator.clipboard.writeText(text).then(() => toast("success", t("billing.license.copied")), (e: unknown) => toast("error", errorText(e)))}><Icon name="Copy" size={14} /> {t("common.copy")}</button>
                    <button className="btn sm" onClick={() => download(`autoflow-brief-${Date.now().toString(36)}.md`, text, "text/markdown")}><Icon name="Download" size={14} /> .md</button>
                  </div>
                </>
              ) : (
                <div className="empty"><div className="tile-icon"><Icon name="FileText" size={26} /></div><p className="small">{t("studio.textEmpty")}</p></div>
              )}
            </div>
          </div>
        )}
        {history.length > 0 && (
          <div className="card stack-sm">
            <h3>{t("studio.history")}</h3>
            {history.slice(0, 10).map((h) => (
              <div key={h.id} className="row small">
                <Icon name={h.kind === "image" ? "Image" : "FileText"} size={14} />
                <span className="grow truncate">{h.prompt}</span>
                <span className="subtle">{h.model}</span>
                <span className="subtle">{formatRelative(h.at)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Shell>
  );
}
