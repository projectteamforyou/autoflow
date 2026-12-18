/**
 * Whole-file import problems (reported by @autoflow/core in English, see IMPORT_PROBLEMS) in the
 * user's language, with the lead that fits them: "ask the sender for a new link" only helps when the
 * file or link itself is damaged, not when it is a backup or comes from a newer app.
 */
import { IMPORT_PROBLEMS, type ValidationIssue } from "@autoflow/core";
import { t } from "../i18n";

/** Where backups are restored / single flows are imported, in the user's language ("Settings → Your data → Restore backup"). */
export const restoreWhere = (): string => `${t("nav.settings")} → ${t("settings.data")} → ${t("settings.restore")}`;
export const importWhere = (): string => `${t("nav.flows")} → ${t("import.file")}`;

/** Whole-file problem text, or null for field-level validation issues. `damaged`: the sender can fix it with a new copy. */
export function importProblem(message: string): { text: string; damaged: boolean } | null {
  switch (message) {
    case IMPORT_PROBLEMS.tooLarge:
    case "share code too large":
      return { text: t("import.err.tooLarge"), damaged: false };
    case IMPORT_PROBLEMS.empty:
      return { text: t("import.err.empty"), damaged: true };
    case IMPORT_PROBLEMS.notJson:
      return { text: t("import.err.json"), damaged: true };
    case IMPORT_PROBLEMS.truncated:
      return { text: t("import.err.truncated"), damaged: true };
    case IMPORT_PROBLEMS.notFlow:
      return { text: t("import.err.notFlow"), damaged: true };
    case IMPORT_PROBLEMS.backup:
      return { text: t("import.err.backup", { where: restoreWhere() }), damaged: false };
    case IMPORT_PROBLEMS.newer:
      return { text: t("import.err.newer"), damaged: false };
    case "invalid share code":
      return { text: t("import.err.code"), damaged: true };
    default:
      return null;
  }
}

/** One line for a toast: the whole-file problem, or the first field issue ("steps.2.ms: Number must be …"). */
export function importProblemText(issues: readonly ValidationIssue[]): string {
  const first = issues[0];
  if (!first) return t("import.invalid");
  const known = importProblem(first.message);
  if (known) return known.text;
  return first.path ? `${t("import.invalid")} (${first.path}: ${first.message})` : `${t("import.invalid")} (${first.message})`;
}
