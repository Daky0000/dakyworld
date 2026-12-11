import { useId, useRef } from "react";
import { Button } from "./ui";
import { useDialogFocus } from "./ConfirmDialog";

export type PublishDestination = "repository" | "hosted" | "wordpress" | "demo";

/**
 * The short check in front of Publish. Dan made Publish one click on
 * 17 Oct 2026 because the full review read as a wall of faults on a page that
 * was fine; on 7 Dec 2026 he chose this instead: one screen that says which
 * website and page, what changes, who is publishing and when it will be live,
 * and nothing else. The full review (guard checks, visual comparison,
 * scheduling, approval links) is still under More.
 */
export function PublishConfirm({
  siteName,
  pageTitle,
  pagePath,
  publisher,
  changes,
  structureChanges,
  sharedNote,
  destination,
  pending,
  onConfirm,
  onCancel,
  onFullReview,
  onQualityChecks,
}: {
  siteName: string;
  pageTitle: string;
  pagePath: string;
  publisher: string;
  changes: Array<{ id: string; label: string; after: string }>;
  structureChanges: string[];
  /** Set when shared elements carry unpublished changes, which this publish does not send. */
  sharedNote?: string | null;
  destination: PublishDestination;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onFullReview?: () => void;
  onQualityChecks?: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(panel, onCancel, pending);
  const total = changes.length + structureChanges.length;
  const shown = changes.slice(0, 8);
  const when = destination === "hosted"
    ? "Your changes go live as soon as you publish."
    : destination === "wordpress"
      ? "Your changes are saved into the WordPress page and are live once WordPress has saved them."
      : destination === "demo"
        ? "The demo page updates as soon as you publish."
        : "Your website's host rebuilds the site after you publish. That usually takes one to three minutes, and the editor tells you when the change is live.";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4">
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl border border-line bg-white shadow-xl outline-none">
        <div className="border-b border-line px-6 py-4">
          <h2 id={titleId} className="font-display text-lg tracking-[-.02em]">Publish changes to {pageTitle || pagePath}?</h2>
          <p className="mt-1 text-xs text-muted">{siteName} · {pagePath} · publishing as {publisher}</p>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4 text-sm">
          <p className="font-medium text-ink">{total === 1 ? "One change" : `${total} changes`} will be published:</p>
          <ul className="mt-2 space-y-1.5">
            {shown.map((change) => (
              <li key={change.id} className="rounded-lg border border-line px-3 py-2">
                <span className="font-medium text-ink">{change.label}</span>
                {change.after && <span className="mt-0.5 block truncate text-xs text-muted" title={change.after}>Now: {change.after}</span>}
              </li>
            ))}
            {changes.length > shown.length && <li className="text-xs text-muted">and {changes.length - shown.length} more.</li>}
            {structureChanges.map((line, index) => <li key={`structure-${index}`} className="rounded-lg border border-line px-3 py-2 text-ink">{line}</li>)}
          </ul>
          {sharedNote && <p className="mt-3 rounded-lg bg-cream px-3 py-2 text-xs text-muted">{sharedNote}</p>}
          <p className="mt-4 text-xs leading-relaxed text-muted">{when}</p>
          {onQualityChecks && <Button variant="ghost" size="sm" onClick={onQualityChecks} disabled={pending}>Check accessibility, links, images and layout</Button>}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-6 py-4">
          {onFullReview ? <Button variant="ghost" size="sm" onClick={onFullReview} disabled={pending}>Full review…</Button> : <span />}
          <div className="flex gap-2">
            <Button variant="secondary" onClick={onCancel} disabled={pending}>Not yet</Button>
            <span data-autofocus=""><Button variant="primary" onClick={onConfirm} disabled={pending}>{pending ? "Publishing…" : "Publish changes"}</Button></span>
          </div>
        </div>
      </div>
    </div>
  );
}
