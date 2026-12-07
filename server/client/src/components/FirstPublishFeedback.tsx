import { useState } from "react";
import { api } from "../lib/api";
import { tourSeen, updateUiState, useUiState } from "../lib/uiState";

/** Asked once per person, on the account, after their first publish that is confirmed live. */
export const FIRST_PUBLISH_FEEDBACK = "first-publish-feedback";

const ANSWERS = [
  ["yes", "Yes"],
  ["partly", "Partly"],
  ["no", "No"],
] as const;

/**
 * One question, once: "Were you able to make the change you came here to
 * make?" (the commercial-readiness brief, §6.5). Three answers and an
 * optional comment, stored on the website's activity. It sits beside the
 * "live" note rather than in front of the editor, and closing it counts as
 * having been asked: it never comes back.
 */
export function FirstPublishFeedback({ siteId }: { siteId: string }) {
  const uiState = useUiState();
  const [answer, setAnswer] = useState<(typeof ANSWERS)[number][0] | null>(null);
  const [comment, setComment] = useState("");
  const [sent, setSent] = useState(false);
  if (tourSeen(uiState, FIRST_PUBLISH_FEEDBACK) && !sent) return null;
  const finish = (status: "done" | "dismissed") => updateUiState({ tours: { [FIRST_PUBLISH_FEEDBACK]: { status, at: new Date().toISOString() } } });
  const send = () => {
    if (!answer) return;
    setSent(true);
    finish("done");
    // Best effort: a lost answer is not worth an error in somebody's face.
    void api.post(`/website/sites/${encodeURIComponent(siteId)}/feedback`, { answer, stage: "first-publish", ...(comment.trim() ? { comment: comment.trim() } : {}) }).catch(() => undefined);
  };
  return (
    <section aria-label="Quick question" className="fixed bottom-24 right-4 z-[200] w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-line bg-white p-4 text-sm text-ink shadow-xl">
      {sent ? (
        <div className="flex items-start justify-between gap-3">
          <p role="status">Thank you. That helps us make the editor better.</p>
          <button type="button" className="text-xs text-muted hover:text-ink" onClick={() => setSent(false)}>Close</button>
        </div>
      ) : (
        <>
          <div className="flex items-start justify-between gap-3">
            <p className="font-semibold" id="first-publish-question">Were you able to make the change you came here to make?</p>
            <button type="button" aria-label="Close the question" className="text-muted hover:text-ink" onClick={() => finish("dismissed")}>×</button>
          </div>
          <div className="mt-3 flex gap-2" role="radiogroup" aria-labelledby="first-publish-question">
            {ANSWERS.map(([key, label]) => (
              <button key={key} type="button" role="radio" aria-checked={answer === key} onClick={() => setAnswer(key)} className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${answer === key ? "border-blue bg-blue text-white" : "border-line text-ink hover:border-blue"}`}>{label}</button>
            ))}
          </div>
          {answer && (
            <>
              <label className="mt-3 block text-xs text-muted">Anything you'd like to tell us? <span className="font-normal">(optional)</span>
                <textarea className="mt-1 block w-full rounded-lg border border-line px-2.5 py-1.5 text-sm text-ink" rows={2} maxLength={1000} value={comment} onChange={(event) => setComment(event.target.value)} />
              </label>
              <button type="button" className="mt-3 w-full rounded-lg bg-ink px-3 py-2 text-xs font-semibold text-white" onClick={send}>Send</button>
            </>
          )}
        </>
      )}
    </section>
  );
}
