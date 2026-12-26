import { t } from "../i18n";
import { useStore, type Toast } from "./store";

/**
 * A notice with "Undo". Notices with a button stay until they are closed, and these lay over the buttons at the top right
 * of the page: they leave by themselves, but not as fast as plain ones.
 */
export function toastUndo(kind: Toast["kind"], text: string, undo: () => void, ms = 12_000): void {
  useStore.getState().toast(kind, text, { label: t("common.undo"), run: undo });
  const id = useStore.getState().toasts.at(-1)?.id;
  if (id !== undefined) setTimeout(() => useStore.getState().dismissToast(id), ms);
}
