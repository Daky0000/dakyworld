import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useConfirm, useDialogFocus } from "./ConfirmDialog";

type Checkpoint = { id: string; name: string; automatic: boolean; revision: number; actorName: string; createdAt: string };
type Preview = { id: string; name: string; html: string | null; compatible: boolean; changes: number; note: string };

export function WebsiteCheckpoints({ pageId, revision, canEdit, onChanged }: { pageId: string; revision: number; canEdit: boolean; onChanged: () => void }) {
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [confirm, askConfirm] = useConfirm();
  const qc = useQueryClient();
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel, () => setPreview(null), false, Boolean(preview));
  const rows = useQuery({ queryKey: ["website", "checkpoints", pageId], queryFn: async ({ signal }) => {
    const result = await api.get<Checkpoint[]>(`/website/pages/${pageId}/checkpoints`, signal);
    return Array.isArray(result) ? result : [];
  } });
  const create = useMutation({
    mutationFn: () => api.post(`/website/pages/${pageId}/checkpoints`, { name: name.trim(), ifRevision: revision }),
    onSuccess: () => { setName(""); setError(""); void qc.invalidateQueries({ queryKey: ["website", "checkpoints", pageId] }); onChanged(); },
    onError: e => setError(e.message),
  });
  const restore = useMutation({
    mutationFn: (id: string) => api.post(`/website/pages/${pageId}/checkpoints/${id}/restore`, { ifRevision: revision }),
    onSuccess: () => { setPreview(null); setError(""); onChanged(); void qc.invalidateQueries({ queryKey: ["website", "checkpoints", pageId] }); },
    onError: e => setError(e.message),
  });
  const inspect = useMutation({ mutationFn: (id: string) => api.get<Preview>(`/website/pages/${pageId}/checkpoints/${id}`), onSuccess: setPreview, onError: e => setError(e.message) });
  return <section className="dx-stack" aria-label="Draft checkpoints">
    {confirm}
    <h3 className="dx-lt">Draft checkpoints</h3>
    <p className="dx-hint">Saved drafts up to 8 MB get a snapshot every five minutes. Keep up to 50 named checkpoints and 100 automatic snapshots.</p>
    {canEdit && <form className="dx-f" onSubmit={e => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
      <label className="dx-fl" htmlFor="checkpoint-name">Checkpoint name</label>
      <input id="checkpoint-name" maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="Before homepage changes" />
      <button className="dx-btn dx-soft" disabled={!name.trim() || create.isPending}>Save checkpoint</button>
    </form>}
    {(error || rows.error) && <p role="alert" className="dx-note warn">{error || rows.error?.message}</p>}
    {rows.isLoading && <p className="dx-hint">Loading checkpoints…</p>}
    {rows.data?.length === 0 && <p className="dx-hint">Your next saved change creates the first snapshot.</p>}
    {rows.data?.map(row => <button key={row.id} type="button" className="dx-row" disabled={inspect.isPending} onClick={() => inspect.mutate(row.id)}>
      <span><strong>{row.name}</strong><span className="dx-hint" style={{ display: "block" }}>{new Date(row.createdAt).toLocaleString()} · {row.actorName}</span></span>
    </button>)}
    {preview && <div className="fixed inset-0 z-[70] flex items-center justify-center bg-ink/40 p-4">
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Preview ${preview.name}`} className="flex h-[85vh] w-full max-w-5xl flex-col rounded-xl bg-white p-4 text-ink">
        <div className="flex flex-wrap items-center justify-between gap-3"><h3>{preview.name}</h3><button className="dx-btn dx-soft" onClick={() => setPreview(null)}>Close preview</button></div>
        <p className="my-3 text-sm">{preview.note}</p>
        {preview.compatible ? <iframe title="Checkpoint preview" sandbox="" referrerPolicy="no-referrer" srcDoc={preview.html ?? ""} className="min-h-0 flex-1 border border-line" /> : <p role="alert">The published source changed. This checkpoint cannot safely replace the current draft.</p>}
        {canEdit && <button className="dx-btn dx-soft mt-3" disabled={!preview.compatible || restore.isPending} onClick={() => void askConfirm({ title: "Restore this checkpoint?", body: "Your current draft is saved as a checkpoint first. Nothing changes on the live site.", confirmLabel: "Restore as draft" }).then(ok => { if (ok) restore.mutate(preview.id); })}>Restore checkpoint as draft</button>}
      </div>
    </div>}
  </section>;
}
