/**
 * Admin → Usage: anonymous counters from GET /v1/admin/stats — visits and downloads per day, the first-use funnel
 * per surface (where people stop) and how long a visible session lasts. No person is identifiable in any of it.
 */
import { useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { Seg } from "../components/ui";
import { api } from "../lib/api";
import { useT } from "../i18n";
import { errorText } from "../lib/errorText";
import { pct, everyDay, summarize, type DailyRow, type Surface } from "../lib/usage";

interface AdminStats {
  days: number;
  daily: DailyRow[];
  online: Record<Surface, number>;
}

export function UsageCard() {
  const t = useT();
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const [data, setData] = useState<AdminStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setError(null);
    api<AdminStats>(`/v1/admin/stats?days=${days}`)
      .then((r) => alive && setData(r))
      .catch((e: unknown) => alive && setError(errorText(e)));
    return () => {
      alive = false;
    };
  }, [days]);
  const sum = useMemo(() => (data ? summarize(data.daily) : null), [data]);
  const maxDay = sum ? Math.max(1, ...sum.days.map((d) => Math.max(d.visits, d.downloads))) : 1;
  // The server counts by days of Korea (en-CA writes dates as YYYY-MM-DD).
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });

  return (
    <section className="card stack-sm usage-card">
      <div className="row wrap" style={{ justifyContent: "space-between" }}>
        <h3><Icon name="Activity" size={16} /> {t("admin.usage.title")}</h3>
        <Seg value={days} onChange={setDays} label={t("admin.usage.range")} options={[{ value: "7", label: t("admin.usage.days", { n: 7 }) }, { value: "30", label: t("admin.usage.days", { n: 30 }) }, { value: "90", label: t("admin.usage.days", { n: 90 }) }]} />
      </div>
      <p className="hint">{t("admin.usage.note")}</p>
      {error ? (
        <div className="callout err small">{error}</div>
      ) : !sum || !data ? (
        <p className="muted small">{t("common.loading")}</p>
      ) : (
        <>
          <div className="table-wrap" role="region" aria-label={t("admin.usage.title")} tabIndex={0}>
            <table className="usage-table small">
              <thead>
                <tr>
                  <th>{t("admin.usage.surface")}</th>
                  <th>{t("admin.usage.online")}</th>
                  <th>{t("admin.usage.visits")}</th>
                  <th>{t("admin.usage.downloads")}</th>
                  <th>{t("admin.usage.ev.first_open")}</th>
                  <th>{t("admin.usage.ev.intro_done")}</th>
                  <th>{t("admin.usage.ev.first_flow")}</th>
                  <th>{t("admin.usage.ev.first_run")}</th>
                  <th>{t("admin.usage.ev.return_d1")}</th>
                  <th>{t("admin.usage.ev.return_d7")}</th>
                  <th>{t("admin.usage.failRate")}</th>
                </tr>
              </thead>
              <tbody>
                {sum.surfaces.map((s) => (
                  <tr key={s.surface}>
                    <th scope="row">{t(`admin.usage.s.${s.surface}`)}</th>
                    <td>{data.online[s.surface] ?? 0}</td>
                    <td>{s.visits}</td>
                    <td>{s.surface === "windows" || s.surface === "android" ? s.downloads : "—"}</td>
                    {s.funnel.map((f) => (
                      <td key={f.step} title={String(f.count)}>
                        {f.step === "first_open" || f.step.startsWith("return_") ? f.count : (
                          <>
                            {pct(f.rate)} <span className="muted">({f.count})</span>
                          </>
                        )}
                      </td>
                    ))}
                    <td>{pct(s.failRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4 className="small">{t("admin.usage.sessions")}</h4>
          <div className="stack-sm">
            {sum.surfaces.filter((s) => s.sessionsTotal > 0).map((s) => (
              <div key={s.surface} className="usage-sessions">
                <span className="small">{t(`admin.usage.s.${s.surface}`)} <span className="muted">({s.sessionsTotal})</span></span>
                <div className="usage-bar" role="img" aria-label={s.sessions.map((b) => `${t(`admin.usage.b.${b.bucket}`)} ${pct(b.share)}`).join(", ")}>
                  {s.sessions.map((b) => (b.share ? <span key={b.bucket} className={`seg-${b.bucket}`} style={{ width: `${b.share * 100}%` }} title={`${t(`admin.usage.b.${b.bucket}`)} · ${pct(b.share)} (${b.count})`} /> : null))}
                </div>
              </div>
            ))}
            <div className="row wrap small muted">
              {(["s10", "m1", "m5", "m30", "long"] as const).map((b) => (
                <span key={b} className="row" style={{ gap: 4 }}><span className={`usage-dot seg-${b}`} /> {t(`admin.usage.b.${b}`)}</span>
              ))}
            </div>
            {sum.surfaces.every((s) => s.sessionsTotal === 0) && <p className="muted small">{t("admin.usage.noData")}</p>}
          </div>

          <h4 className="small">{t("admin.usage.daily")}</h4>
          {sum.days.length === 0 ? (
            <p className="muted small">{t("admin.usage.noData")}</p>
          ) : (
            <div className="usage-days" role="img" aria-label={t("admin.usage.daily")}>
              {everyDay(sum.days, data.days, today, { visits: 0, downloads: 0 }).map((d) => (
                <div key={d.day} className="usage-day" title={`${d.day} · ${t("admin.usage.visits")} ${d.visits} · ${t("admin.usage.downloads")} ${d.downloads}`}>
                  <span className="usage-col" style={{ height: `${(d.visits / maxDay) * 100}%` }} />
                  <span className="usage-col dl" style={{ height: `${(d.downloads / maxDay) * 100}%` }} />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
