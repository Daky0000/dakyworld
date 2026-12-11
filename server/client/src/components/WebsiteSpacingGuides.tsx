import { useRef } from "react";
type Box = { x: number; y: number; w: number; h: number };

/** Editor-only controls: parent bounds and padding adjustments never enter exported markup. */
export function WebsiteSpacingGuides({ element, box, parentBox, zoom, onChange }: {
  element: HTMLElement; box: Box; parentBox: Box | null; zoom: number;
  onChange: (property: string, value: string, commit: boolean) => void;
}) {
  const drag = useRef<{ side: string; start: number; value: number; last: number } | null>(null);
  return <>
    {parentBox && <div aria-hidden="true" style={{ position: "absolute", left: parentBox.x, top: parentBox.y, width: parentBox.w, height: parentBox.h, border: "1px dashed var(--editor-accent)", pointerEvents: "none", zIndex: 8 }}>
      <span style={{ position: "absolute", top: 0, left: 4, background: "var(--editor-bg)", color: "var(--editor-text)", fontSize: 11, padding: "2px 4px" }}>Parent · {Math.round(parentBox.w / zoom)} × {Math.round(parentBox.h / zoom)}px</span>
    </div>}
    {(["top", "right", "bottom", "left"] as const).map(side => {
      const vertical = side === "top" || side === "bottom";
      const value = parseFloat(element.ownerDocument.defaultView?.getComputedStyle(element).getPropertyValue(`padding-${side}`) ?? "0") || 0;
      return <button key={side} type="button" aria-label={`Adjust ${side} padding`} title={`${side} padding: ${Math.round(value)}px. Drag or use arrow keys. Snaps to 4px; Alt uses 1px.`}
        style={{ position: "absolute", zIndex: 25, left: side === "left" ? box.x - 12 : side === "right" ? box.x + box.w - 12 : box.x + box.w / 2 - 20,
          top: side === "top" ? box.y - 12 : side === "bottom" ? box.y + box.h - 12 : box.y + box.h / 2 - 12,
          minWidth: vertical ? 40 : 24, height: 24, borderRadius: 4, background: "var(--editor-accent)", color: "white", fontSize: 10, cursor: vertical ? "ns-resize" : "ew-resize", touchAction: "none" }}
        onPointerDown={event => { event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { side, start: vertical ? event.clientY : event.clientX, value, last: value }; }}
        onPointerMove={event => {
          const current = drag.current;
          if (!current || current.side !== side || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const step = event.altKey ? 1 : 4;
          const direction = side === "bottom" || side === "right" ? -1 : 1;
          const next = Math.max(0, Math.min(1000, Math.round((current.value + ((vertical ? event.clientY : event.clientX) - current.start) / zoom * direction) / step) * step));
          current.last = next; onChange(`padding-${side}`, `${next}px`, false);
        }}
        onPointerUp={event => { const current = drag.current; if (!current) return; drag.current = null; onChange(`padding-${side}`, `${current.last}px`, true); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
        onPointerCancel={() => { const current = drag.current; if (current) onChange(`padding-${side}`, `${current.value}px`, true); drag.current = null; }}
        onKeyDown={event => { if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return; event.preventDefault(); const step = event.altKey ? 1 : event.shiftKey ? 16 : 4; const next = Math.max(0, Math.min(1000, value + (["ArrowUp", "ArrowRight"].includes(event.key) ? step : -step))); onChange(`padding-${side}`, `${next}px`, true); }}
      >{Math.round(value)}</button>;
    })}
  </>;
}
