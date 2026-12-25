import type { Flow } from "@autoflow/core";
import { t } from "../i18n";

/** Texts inside the steps of the built-in templates (packages/core templates.ts) → their translation key. */
export const TEMPLATE_TEXTS: Record<string, string> = {
  "Best regards,\n{{name}}\n{{date()}}": "tplText.signature",
  "Your Name": "tplText.yourName",
  "Rows (fields separated by ; and rows by |)": "tplText.rows",
  "Submit {{fields[0]}}?": "tplText.submit",
  "Eye break": "tplText.eyeTitle",
  "Look at something 20 feet (6 m) away for 20 seconds.": "tplText.eyeBody",
  "Done": "tplText.doneTitle",
  "20 seconds are over. Back to work.": "tplText.doneBody",
  "Smoke test failed": "tplText.smokeFailed",
  "Wind down": "tplText.windTitle",
  "Phone is charging — time to rest.": "tplText.windBody",
  "Site check failed": "tplText.siteFailed",
  "Clipboard cleaned": "tplText.clipTitle",
  "{{len(clip)}} characters": "tplText.clipBody",
  "Focus started": "tplText.focusTitle",
  "25 minutes. You've got this.": "tplText.focusBody",
  "Time for a break": "tplText.breakTitle",
  "Stand up and stretch for 5 minutes.": "tplText.breakBody",
  "Idle run finished": "tplText.idleTitle",
  "{{collected}} rewards collected.": "tplText.idleBody",
  "Daily check-in done": "tplText.dailyTitle",
  "Next one in 24 hours.": "tplText.dailyBody",
};

/** What a template writes and shows (notifications, questions, its signature) in the user's language, too. */
export function inLanguage<F extends Pick<Flow, "steps" | "variables">>(flow: F): F {
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? (Object.hasOwn(TEMPLATE_TEXTS, v) ? t(TEMPLATE_TEXTS[v]!) : v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return { ...flow, steps: walk(flow.steps) as Flow["steps"], variables: walk(flow.variables) as Flow["variables"] };
}
