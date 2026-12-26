/**
 * What went wrong in a run, in the user's language. The engines (TypeScript, Rust, Kotlin) report it in English and with
 * the same words; the common ones are said here, anything else stays as it came.
 */
import type { Flow } from "@autoflow/core";
import { walkSteps } from "@autoflow/core";
import { formatDuration, formatNumber, t } from "../i18n";

const RULES: [RegExp, (m: string[]) => string][] = [
  [/^unknown variable "(.*)"$/s, (m) => t("runerr.unknownVar", { name: m[1]! })],
  [/^unknown function "(.*)"$/s, (m) => t("runerr.unknownFn", { name: m[1]! })],
  [/^variable "[^"]*": (.*) is not a number$/s, (m) => t("runerr.notNumber", { value: m[1]!.replace(/^"(.*)"$/s, "$1") })],
  [/^"(.*)" is not a number$/s, (m) => t("runerr.notNumber", { value: m[1]! })],
  [/^division by zero$/, () => t("runerr.zero")],
  [/^maximum run time reached \(([\d.]+)s\)$/, (m) => t("runerr.maxTime", { time: formatDuration(Number(m[1]) * 1000) })],
  [/^maximum number of steps reached \((\d+)\)$/, (m) => t("runerr.maxSteps", { n: formatNumber(Number(m[1])) })],
  [/^maximum number of actions reached \((\d+)\)$/, (m) => t("runerr.maxActions", { n: formatNumber(Number(m[1])) })],
  [/^maximum number of loop iterations reached \((\d+)\)$/, (m) => t("runerr.maxRounds", { n: formatNumber(Number(m[1])) })],
  [/^step timed out after (\d+) ms$/, (m) => t("runerr.stepTime", { time: formatDuration(Number(m[1])) })],
  [/^(?:pixel )?condition not met within (\d+) ms$/, (m) => t("runerr.condition", { time: formatDuration(Number(m[1])) })],
  [/^secret "(.*)" is not available on this device$/s, (m) => t("runerr.secret", { name: m[1]! })],
];

export function runErrorText(message: string): string {
  for (const [re, say] of RULES) {
    const m = re.exec(message);
    if (m) return say(m);
  }
  return message;
}

/** A step without a name of its own: what kind it is, never its internal id. */
export function stepKind(flow: Pick<Flow, "steps"> | undefined, stepId: string, type?: string): string {
  let kind = type;
  if (!kind && flow) walkSteps(flow.steps, (s) => void (s.id === stepId && (kind = s.type)));
  return kind ? t(`step.${kind}`) : t("ledger.stepGone");
}
