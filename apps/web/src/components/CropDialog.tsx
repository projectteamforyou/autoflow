import { useRef, useState, type PointerEvent } from "react";
import { useT } from "../i18n";
import { NumberInput } from "./DraftInput";
import { Field, Modal } from "./ui";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Smallest picture that can be found again with any certainty. */
export const CROP_MIN = 8;

/** The area between two corners, inside the picture, in whole px. */
export function boxBetween(a: { x: number; y: number }, b: { x: number; y: number }, size: { width: number; height: number }): Box {
  const inX = (v: number) => Math.min(size.width, Math.max(0, Math.round(v)));
  const inY = (v: number) => Math.min(size.height, Math.max(0, Math.round(v)));
  const [x, y] = [Math.min(inX(a.x), inX(b.x)), Math.min(inY(a.y), inY(b.y))];
  return { x, y, w: Math.max(inX(a.x), inX(b.x)) - x, h: Math.max(inY(a.y), inY(b.y)) - y };
}

/** Cuts a part out of a picture of the screen: drawn with the finger or the mouse, or typed in. */
export function CropDialog({ src, onDone, onClose }: { src: string; onDone: (png: Blob) => void; onClose: () => void }) {
  const t = useT();
  const img = useRef<HTMLImageElement>(null);
  const from = useRef<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [box, setBox] = useState<Box | null>(null);
  const at = (e: PointerEvent) => {
    const r = img.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * size.width, y: ((e.clientY - r.top) / r.height) * size.height };
  };
  const ok = box !== null && box.w >= CROP_MIN && box.h >= CROP_MIN;
  const cut = () => {
    if (!ok || !img.current) return;
    const c = document.createElement("canvas");
    c.width = box.w;
    c.height = box.h;
    c.getContext("2d")!.drawImage(img.current, -box.x, -box.y);
    c.toBlob((b) => b && onDone(b), "image/png");
  };
  const pct = (v: number, of: number) => `${(v / of) * 100}%`;
  return (
    <Modal
      title={t("crop.title")}
      icon="Crop"
      wide
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>{t("common.cancel")}</button>
          <button className="btn primary" disabled={!ok} onClick={cut}>{t("crop.use")}</button>
        </>
      }
    >
      <p className="muted small">{t("crop.body")}</p>
      <div
        style={{ position: "relative", width: "fit-content", margin: "0 auto", touchAction: "none", cursor: "crosshair", userSelect: "none", lineHeight: 0 }}
        onPointerDown={(e) => {
          if (!size.width || e.button !== 0) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          from.current = at(e);
          setBox(null);
        }}
        onPointerMove={(e) => void (from.current && setBox(boxBetween(from.current, at(e), size)))}
        onPointerUp={() => void (from.current = null)}
        onPointerCancel={() => void (from.current = null)}
      >
        <img ref={img} src={src} alt={t("crop.alt")} draggable={false} style={{ maxWidth: "100%", maxHeight: "55vh" }} onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
        {box && size.width > 0 && (
          <div aria-hidden style={{ position: "absolute", left: pct(box.x, size.width), top: pct(box.y, size.height), width: pct(box.w, size.width), height: pct(box.h, size.height), outline: "2px solid var(--af-accent)", boxShadow: "0 0 0 9999px rgb(0 0 0 / 45%)", clipPath: "inset(-9999px)", pointerEvents: "none" }} />
        )}
      </div>
      {size.width > 0 && (
        <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(90px, 1fr))", marginTop: 12 }}>
          {(["x", "y", "w", "h"] as const).map((k) => (
            <Field key={k} label={t(`crop.${k}`)}>
              <NumberInput
                className="input"
                min={0}
                max={k === "x" || k === "w" ? size.width : size.height}
                value={box?.[k] ?? 0}
                onChange={(v) => {
                  const b = { x: 0, y: 0, w: 0, h: 0, ...box, [k]: Math.round(v) };
                  setBox(boxBetween({ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y + b.h }, size));
                }}
              />
            </Field>
          ))}
        </div>
      )}
      {box && !ok && <p className="small" role="status" style={{ color: "var(--af-danger)" }}>{t("crop.small", { px: CROP_MIN })}</p>}
    </Modal>
  );
}
