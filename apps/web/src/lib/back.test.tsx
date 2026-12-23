import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { closeOnBack, goBack, useBackCloses } from "./back";
import { popModal, pushModal } from "./modalStack";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Page() {
  const [sheet, setSheet] = useState(true);
  const [menu, setMenu] = useState(true);
  useBackCloses(sheet, () => setSheet(false));
  useBackCloses(menu, () => setMenu(false));
  return <p>{`${sheet ? "sheet " : ""}${menu ? "menu" : ""}`.trim()}</p>;
}

test("Android Back closes a dialog, then menus and sheets one at a time, then leaves", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<Page />));
  const back = () => {
    let took = false;
    act(() => void (took = closeOnBack()));
    return [took, host.textContent];
  };
  const esc = vi.fn();
  window.addEventListener("keydown", esc);
  const dialog = pushModal();
  expect(back()).toEqual([true, "sheet menu"]);
  expect(esc).toHaveBeenCalledOnce();
  popModal(dialog);
  expect(back()).toEqual([true, "sheet"]);
  expect(back()).toEqual([true, ""]);
  expect(back()).toEqual([false, ""]);
  act(() => root.unmount());
});

test("closing a page goes to the one it came from, or to its parent when it was opened directly", () => {
  const navigate = vi.fn();
  history.replaceState({ idx: 3 }, "");
  goBack(navigate, "/atlas");
  expect(navigate).toHaveBeenLastCalledWith(-1);
  history.replaceState(null, "");
  goBack(navigate, "/atlas");
  expect(navigate).toHaveBeenLastCalledWith("/atlas", { replace: true });
});
