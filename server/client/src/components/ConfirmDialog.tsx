import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "./ui";

const dialogStack: HTMLElement[] = [];

/**
 * Keyboard behaviour every modal decision needs: focus moves into the dialog,
 * Tab stays inside it, Escape cancels (unless something is in flight), and
 * focus goes back to whatever opened it. `window.confirm` gave none of this a
 * label a screen reader could tie to the question, and could not say what a
 * decision would affect in more than one plain line.
 */
export function useDialogFocus(panel: RefObject<HTMLElement | null>, onCancel: () => void, busy = false, active = true) {
  const cancel = useRef(onCancel);
  const pending = useRef(busy);
  cancel.current = onCancel;
  pending.current = busy;
  useEffect(() => {
    const current = panel.current;
    if (!current || !active) return;
    dialogStack.push(current);
    const previous = document.activeElement;
    const initial = panel.current?.querySelector<HTMLElement>("[data-autofocus] button, [data-autofocus]") ?? panel.current;
    initial?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (dialogStack.at(-1) !== current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!pending.current) cancel.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(panel.current?.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex='0']") ?? []).filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
      const first = focusable[0], last = focusable.at(-1);
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const top = dialogStack.at(-1) === current;
      const index = dialogStack.indexOf(current);
      if (index >= 0) dialogStack.splice(index, 1);
      if (top && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [panel, active]);
}

/**
 * A yes/no decision with consequences: what it is, what it affects, and two
 * buttons that say what they do. Destructive confirmations get `tone="danger"`,
 * which changes the wording on the button as well as its colour.
 */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "default",
  pending = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const bodyId = useId();
  useDialogFocus(panel, onCancel, pending);
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-ink/40 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget && !pending) onCancel(); }}>
      <div ref={panel} tabIndex={-1} role={tone === "danger" ? "alertdialog" : "dialog"} aria-modal="true" aria-labelledby={titleId} aria-describedby={children ? bodyId : undefined} className="w-full max-w-md rounded-2xl border border-line bg-white p-6 shadow-xl outline-none">
        <h2 id={titleId} className="font-display text-lg tracking-[-.02em]">{title}</h2>
        {children && <div id={bodyId} className="mt-2 text-sm leading-relaxed text-muted">{children}</div>}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          {/* A destructive question starts on Cancel, so a stray Enter keeps things as they are. */}
          <span data-autofocus={tone === "danger" ? "" : undefined}><Button variant="secondary" onClick={onCancel} disabled={pending}>{cancelLabel}</Button></span>
          <span data-autofocus={tone === "danger" ? undefined : ""}><Button variant={tone === "danger" ? "danger" : "primary"} onClick={onConfirm} disabled={pending}>
            {pending ? "Working…" : confirmLabel}
          </Button></span>
        </div>
      </div>
    </div>
  );
}

type ConfirmRequest = { title: string; body?: ReactNode; confirmLabel: string; cancelLabel?: string; tone?: "default" | "danger" };

/**
 * `window.confirm` as a promise, drawn as a `ConfirmDialog`. Render `dialog`
 * once in the component; `ask` resolves true on confirm and false on cancel.
 */
export function useConfirm(): [ReactNode, (request: ConfirmRequest) => Promise<boolean>] {
  const [request, setRequest] = useState<(ConfirmRequest & { resolve: (ok: boolean) => void }) | null>(null);
  const ask = useCallback((next: ConfirmRequest) => new Promise<boolean>((resolve) => setRequest({ ...next, resolve })), []);
  const finish = (ok: boolean) => { request?.resolve(ok); setRequest(null); };
  // Portalled, so it can be rendered anywhere in the caller's tree.
  const dialog = request ? createPortal(
    <ConfirmDialog title={request.title} confirmLabel={request.confirmLabel} cancelLabel={request.cancelLabel} tone={request.tone} onConfirm={() => finish(true)} onCancel={() => finish(false)}>
      {request.body}
    </ConfirmDialog>,
    document.body,
  ) : null;
  return [dialog, ask];
}
