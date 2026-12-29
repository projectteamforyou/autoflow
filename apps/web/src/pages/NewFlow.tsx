import { SITE_URL } from "../lib/site";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Recorder } from "../components/Recorder";
import { createFromKind, createFromTable } from "../lib/actions";
import { TableDialog } from "../components/TableDialog";
import { useStore } from "../lib/store";
import { getLocale, useT } from "../i18n";
import { hasNativeBridge, platform } from "../platform";
import { dropUntouched, markFresh } from "../lib/freshFlow";
import { saveRecording } from "../lib/recording";
import { errorText } from "../lib/errorText";

/** /new/:kind — creates a flow and opens it. "record" opens the native recorder or the canvas recorder. */
export function NewFlowPage() {
  const { kind = "click" } = useParams();
  const t = useT();
  const navigate = useNavigate();
  // The welcome tour opens a starter flow; it is not counted as the user's own first flow.
  const fromIntro = (useLocation().state as { fromIntro?: boolean } | null)?.fromIntro === true;
  // Keyed by kind: the same page instance is reused when only :kind changes (command palette).
  const once = useRef<string | null>(null);
  // Back leads here after a double click on a tile (and a reload may): another flow is not what was asked for.
  const cameBack = useNavigationType() === "POP" && useLocation().key !== "default";
  useEffect(() => {
    if (once.current === kind || kind === "record" || kind === "table") return;
    once.current = kind;
    if (cameBack) return void navigate("/flows", { replace: true });
    dropUntouched()
      .then(() => createFromKind(kind, { fromIntro }))
      .then((f) => {
        if (!fromIntro) markFresh(f);
        navigate(`/flows/${f.id}`, { replace: true });
      })
      .catch((e: unknown) => {
        // A refused save (full storage, schema) — in words, not a bare "QuotaExceededError" or an empty toast.
        useStore.getState().toast("error", errorText(e));
        navigate("/flows", { replace: true });
      });
  }, [kind, navigate, fromIntro, cameBack]);
  if (kind === "table") return <TableStart />;
  if (kind === "record") return hasNativeBridge ? <NativeRecorder /> : <RecordIntro />;
  return (
    <Shell title={<h1>{t("flows.new")}</h1>}>
      <div className="page"><p className="muted">{t("common.loading")}</p></div>
    </Shell>
  );
}

/** Name the new flow's loop gives each row (formFillFlow). */
const TABLE_ITEM = new Set(["row"]);

/** Paste a table, get a flow that fills in a form from it row by row. */
function TableStart() {
  const t = useT();
  const navigate = useNavigate();
  const saving = useRef(false);
  return (
    <Shell title={<h1>{t("home.quick.table")}</h1>}>
      <div className="page" />
      <TableDialog
        taken={TABLE_ITEM}
        canReadFiles={platform === "windows"}
        note={() => t(platform === "android" ? "table.fillAndroid" : "table.fill")}
        confirmLabel={t("table.create")}
        onClose={() => navigate("/", { replace: true })}
        onDone={(rows, columns, live) => {
          if (saving.current) return;
          saving.current = true;
          createFromTable(rows, columns, live)
            .then((f) => navigate(`/flows/${f.id}`, { replace: true }))
            .catch((e: unknown) => {
              saving.current = false;
              useStore.getState().toast("error", errorText(e));
            });
        }}
      />
    </Shell>
  );
}

function RecordIntro() {
  const t = useT();
  const navigate = useNavigate();
  return (
    <Shell title={<h2>{t("home.quick.record")}</h2>}>
      <div className="page" style={{ maxWidth: 680 }}>
        <div className="card pad-lg stack">
          <div className="tile-icon" style={{ background: "#EF4444" }}><Icon name="Radio" /></div>
          <h1>{t("record.webTitle")}</h1>
          <p className="muted">{t("record.webBody")}</p>
          <div className="row wrap">
            <button className="btn primary" onClick={() => navigate("/canvas?record=1")}><Icon name="Radio" size={16} /> {t("record.openCanvas")}</button>
            <a className="btn" href={`${SITE_URL}/${getLocale()}/download/`} target="_blank" rel="noopener"><Icon name="Download" size={16} /> {t("home.getApps")}</a>
          </div>
        </div>
      </div>
    </Shell>
  );
}

function NativeRecorder() {
  const t = useT();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  // Once: going back to this page or loading it again must not start a recording.
  const [now] = useState(params.get("now") === "1");
  useEffect(() => void (now && setParams({}, { replace: true })), []);
  return (
    <Shell title={<h2>{t("home.quick.record")}</h2>}>
      <div className="page" style={{ maxWidth: 680 }}>
        <Recorder
          startNow={now}
          onDone={async (rec, leaving) => {
            const f = await saveRecording(rec);
            if (!f) return;
            if (leaving) useStore.getState().toast("success", t("canvas.recordingSaved", { name: f.name }));
            else navigate(`/flows/${f.id}?step=__flow`, { replace: true });
          }}
        />
      </div>
    </Shell>
  );
}
