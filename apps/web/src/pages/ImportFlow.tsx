import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { decodeShareCode, type ImportResult } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { ImportReview } from "../components/ImportReview";
import { useT } from "../i18n";
import { errorText } from "../lib/errorText";

export function ImportFlowPage() {
  const t = useT();
  const [params] = useSearchParams();
  const [result, setResult] = useState<ImportResult | null>(null);
  const navigate = useNavigate();
  useEffect(() => {
    const code = params.get("code");
    if (code) decodeShareCode(code).then(setResult, (e: unknown) => setResult({ ok: false, issues: [{ path: "", message: errorText(e) }] }));
    else setResult({ ok: false, issues: [{ path: "", message: t("import.missingCode") }] });
  }, [params]);
  return (
    <Shell title={<h1>{t("import.review")}</h1>}>
      <div className="page">{result ? <ImportReview result={result} onClose={() => navigate("/flows", { replace: true })} /> : <p className="muted">{t("common.loading")}</p>}</div>
    </Shell>
  );
}
