import { useState, useRef, useEffect } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import {
  IconAlertCircle,
  IconCheck,
  IconCopy,
  IconFileText,
  IconMessageSquare,
  IconMove,
  IconTrash,
  IconUndo,
  IconUploadCloud,
} from "./WebsiteIcons";
import { strengthOf } from "../lib/types";
import type {
  FieldEdit,
  SiteAgentPlan,
  SiteAgentApplyResult,
  SiteAgentAttachment,
  SiteAgentPermissionMode,
} from "../lib/types";

type ChatMessage = {
  id: string;
  sender: "user" | "agent";
  text: string;
  timestamp: string;
  userPrompt?: string;
  attachments?: SiteAgentAttachment[];
  plan?: SiteAgentPlan | null;
  /** How the router sized the request and which model answered — one quiet line under the reply. */
  routed?: { level: string; sentence: string; model?: string; credits?: number; skills?: string[] } | null;
  /** A question's answers, as buttons that send them. */
  options?: string[];
  /** Next requests the agent suggests, as buttons that send them. */
  suggestions?: string[];
  /** What a review found, most important first. */
  findings?: SiteAgentPlan["findings"];
  applied?: boolean;
  autoApplied?: boolean;
  publishedLive?: boolean;
  publishingLive?: boolean;
  escalatedTicketId?: string | null;
  escalatedReportNumber?: string | null;
  escalating?: boolean;
  requiresApproval?: boolean;
  applyResult?: SiteAgentApplyResult | null;
  error?: string | null;
};

const PERMISSION_MODE_STORAGE_KEY = "dw.websiteAgent.permissionMode";

const PERMISSION_MODES: Array<{
  id: SiteAgentPermissionMode;
  label: string;
  shortLabel: string;
  badgeClass: string;
  description: string;
}> = [
  {
    id: "full",
    label: "Full Auto-Edit (Edit Everything)",
    shortLabel: "Full Auto",
    badgeClass: "bg-positive/15 text-positive border-positive/30",
    description:
      "Automatically executes all edits across the page or entire site. Only asks for approval before deleting elements or replacing entire text.",
  },
  {
    id: "smart",
    label: "Smart Auto-Edit (Default)",
    shortLabel: "Smart Auto",
    badgeClass: "bg-blue/20 text-blue border-blue/30",
    description:
      "Automatically applies routine edits, and asks for permission before deletions, replacing entire text, or whole-site changes across multiple pages.",
  },
  {
    id: "ask",
    label: "Ask First (Always Confirm)",
    shortLabel: "Ask First",
    badgeClass: "bg-warn/15 text-warn-text border-warn/30",
    description:
      "Always shows a change proposal and waits for your explicit approval before modifying anything.",
  },
];

function SparkIcon({ className = "h-6 w-6" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M9 4.5a.75.75 0 01.721.544l.813 2.846a3.75 3.75 0 002.576 2.576l2.846.813a.75.75 0 010 1.442l-2.846.813a3.75 3.75 0 00-2.576 2.576l-.813 2.846a.75.75 0 01-1.442 0l-.813-2.846a3.75 3.75 0 00-2.576-2.576l-2.846-.813a.75.75 0 010-1.442l2.846-.813A3.75 3.75 0 007.466 7.89l.813-2.846A.75.75 0 019 4.5zM18 1.5a.75.75 0 01.728.568l.258 1.036c.236.944.976 1.684 1.92 1.92l1.036.258a.75.75 0 010 1.456l-1.036.258c-.944.236-1.684.976-1.92 1.92l-.258 1.036a.75.75 0 01-1.456 0l-.258-1.036a2.625 2.625 0 00-1.92-1.92l-1.036-.258a.75.75 0 010-1.456l1.036-.258a2.625 2.625 0 001.92-1.92l.258-1.036A.75.75 0 0118 1.5zM16.5 15a.75.75 0 01.712.513l.394 1.183c.15.447.5.799.948.948l1.183.395a.75.75 0 010 1.422l-1.183.395c-.447.15-.799.5-.948.948l-.395 1.183a.75.75 0 01-1.422 0l-.395-1.183a1.5 1.5 0 00-.948-.948l-1.183-.395a.75.75 0 010-1.422l1.183-.395c.447-.15.799-.5.948-.948l.395-1.183A.75.75 0 0116.5 15z"
      />
    </svg>
  );
}

function PermissionModeIcon({
  mode,
  className = "h-4 w-4",
}: {
  mode: SiteAgentPermissionMode;
  className?: string;
}) {
  if (mode === "full") {
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
      </svg>
    );
  }
  if (mode === "ask") {
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
        />
      </svg>
    );
  }
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z"
      />
    </svg>
  );
}

/** The server's own limits (`siteAgentCommandSchema`), so they are met here rather than refused there. */
const MAX_PROMPT_LENGTH = 3_000;
const MAX_ATTACHMENTS = 10;

function shouldPlanRequireApproval(plan: SiteAgentPlan, mode: SiteAgentPermissionMode): boolean {
  const hasActions =
    plan.summary.totalChanges > 0 ||
    (plan.structuralActions?.length ?? 0) > 0 ||
    Boolean(plan.editorCommand);
  if (!hasActions) return false;

  // A review's fixes are proposals the person asked to see, in every mode.
  if (plan.actionKind === "review") return true;

  // Undo / Redo execute directly unless in strict "ask" mode
  if (plan.editorCommand === "undo" || plan.editorCommand === "redo") {
    return mode === "ask";
  }

  // Discard draft or deleting elements ALWAYS requires approval
  if (plan.editorCommand === "discard") return true;
  if (plan.structuralActions?.some((a) => a.kind === "remove")) return true;

  // High-risk actions (deletions, clearing text, or replacing entire text blocks) ALWAYS require approval
  if (plan.riskLevel === "high") return true;
  if (
    plan.approvalReasons?.some((r) =>
      /delet|remove|clear|entire text|discard/i.test(r),
    )
  ) {
    return true;
  }

  if (mode === "ask") return true;

  if (mode === "smart") {
    // Smart mode also asks permission for whole-site multi-page changes or backend-flagged approval items
    if (plan.requiresApproval) return true;
    if (plan.summary.affectedPages > 1) return true;
  }

  // In "full" mode, routine single-page and multi-page edits (colors, fonts, phone numbers, backgrounds, links, duplicate/move) execute automatically!
  return false;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function WebsiteAgentChat({
  pageId,
  pageTitle,
  siteId,
  siteName,
  selectedFieldId,
  fieldLabel,
  onClearSelection,
  edits,
  canEdit,
  canPublish = false,
  canUndo = false,
  canRedo = false,
  onApplyLocalEdits,
  onUndo,
  onRedo,
  onStructureAction,
  draftRevision,
  persistEdits,
  onDiscardDraft,
  onReloadPreview,
  open,
  onOpenChange,
  anchor,
}: {
  pageId: string;
  pageTitle: string;
  siteId: string;
  siteName: string;
  selectedFieldId: string | null;
  fieldLabel?: string | null;
  /** Clears the editor's selection, from the "Working on" chip. */
  onClearSelection?: () => void;
  edits: Record<string, FieldEdit>;
  canEdit: boolean;
  /** Without publish rights the plan is applied to drafts only; the server would refuse the batch publish anyway. */
  canPublish?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  onApplyLocalEdits: (values: Record<string, FieldEdit>) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  /** Settles once the layout change has saved, so the apply after it is sent against the new revision. */
  onStructureAction?: (
    kind: "remove" | "duplicate" | "before" | "after",
    fieldId: string,
    targetId?: string,
  ) => void | Promise<unknown>;
  /**
   * The revision of this page the editor last saved or loaded. The apply sends
   * it for this page instead of the plan's: the editor's own autosave landing
   * while the assistant thinks is not somebody else's work, and the server
   * refuses a whole plan whose page has moved on.
   */
  draftRevision?: () => number;
  /**
   * Saves edits to the open page through the editor's own save, and settles
   * once they are saved. When the host gives it, the open page never goes to
   * the agent's apply route: two writers at one revision meant one of them was
   * always refused. With no edits it saves whatever is waiting.
   */
  persistEdits?: (edits: Record<string, FieldEdit>) => Promise<void>;
  onDiscardDraft?: () => void;
  onReloadPreview?: () => void;
  /**
   * When the host passes these, it owns the open state and the button that
   * opens the chat — the editor docks it in its toolbar — and the floating
   * launcher is not drawn. The launcher sat over the bottom-right corner of the
   * page being edited, on top of whatever that page had there.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Where the host's dock is: the panel opens centred just above it. */
  anchor?: { left: number; bottom: number } | null;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const docked = open !== undefined;
  const isOpen = docked ? open : ownOpen;
  const setIsOpen = (next: boolean | ((previous: boolean) => boolean)) => {
    const value = typeof next === "function" ? next(isOpen) : next;
    if (docked) onOpenChange?.(value);
    else setOwnOpen(value);
  };
  const [input, setInput] = useState("");
  const [isPending, setIsPending] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<SiteAgentAttachment[]>([]);
  const [showPermissionMenu, setShowPermissionMenu] = useState(false);

  const [permissionMode, setPermissionMode] = useState<SiteAgentPermissionMode>(() => {
    try {
      const saved = localStorage.getItem(PERMISSION_MODE_STORAGE_KEY);
      if (saved === "full" || saved === "smart" || saved === "ask") return saved;
    } catch {
      // ignore storage errors
    }
    return "smart";
  });

  function selectPermissionMode(next: SiteAgentPermissionMode) {
    setPermissionMode(next);
    setShowPermissionMenu(false);
    try {
      localStorage.setItem(PERMISSION_MODE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }

  const initialWelcomeMessage: ChatMessage = {
    id: "welcome",
    sender: "agent",
    text: `Hi! I'm the Builder agent for ${siteName}. I can see the whole page you have open:\n\n• Change words, pictures, links and styling, on the element you select or the one you describe\n• Add a ready-made section where you want it, and animate what is on the page\n• Review a page and propose fixes, and change fonts, colours, phone numbers and emails across the site\n• Duplicate, move or delete parts of the page, and undo or redo\n\nWhen I'm not sure what you mean, I'll ask. The shield icon above sets when I ask before changing anything.`,
    timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  };

  const chatStorageKey = `dw.websiteAgent.chat.${siteId}`;
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    try {
      const cached = sessionStorage.getItem(chatStorageKey);
      if (cached) {
        const parsed = JSON.parse(cached) as ChatMessage[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return [initialWelcomeMessage];
  });
  const [excludedFieldsByMsg, setExcludedFieldsByMsg] = useState<Record<string, string[]>>({});
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(chatStorageKey, JSON.stringify(messages.slice(-30)));
    } catch {
      // ignore storage quota errors
    }
  }, [messages, chatStorageKey]);

  function toggleFieldSelection(messageId: string, pageIdKey: string, fieldIdKey: string) {
    const composite = `${pageIdKey}:${fieldIdKey}`;
    setExcludedFieldsByMsg((prev) => {
      const current = prev[messageId] ?? [];
      const exists = current.includes(composite);
      return {
        ...prev,
        [messageId]: exists ? current.filter((k) => k !== composite) : [...current, composite],
      };
    });
  }

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (isOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isOpen]);

  // Focus input when chat opens
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [isOpen]);

  async function handleFilesSelected(files: FileList | File[]) {
    const chosen = Array.from(files);
    // The server takes ten with one message; more used to fail the request whole.
    const list = chosen.slice(0, Math.max(0, MAX_ATTACHMENTS - pendingAttachments.length));
    if (list.length < chosen.length) {
      setMessages((prev) => [...prev, {
        id: `err-attach-${Date.now()}`,
        sender: "agent",
        text: `Up to ${MAX_ATTACHMENTS} files can go with one message, so ${chosen.length - list.length === 1 ? "one was" : `${chosen.length - list.length} were`} left out.`,
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      }]);
    }
    if (!list.length || !canEdit) return;

    setIsUploading(true);
    try {
      const uploaded: SiteAgentAttachment[] = [];
      for (const file of list) {
        const dataUrl = await fileToDataUrl(file);
        const rawBase64 = dataUrl.replace(/^data:[^;]+;base64,/i, "");
        const asset = await api.post<SiteAgentAttachment>(
          `/website/sites/${siteId}/agent/upload`,
          {
            filename: file.name,
            data: rawBase64,
            dataUrl,
            alt: file.name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " "),
          },
        );
        uploaded.push(asset);
      }
      setPendingAttachments((prev) => [...prev, ...uploaded]);
    } catch (err) {
      const errorMsg: ChatMessage = {
        id: `err-upload-${Date.now()}`,
        sender: "agent",
        text:
          err instanceof Error
            ? `Attachment upload failed: ${err.message}`
            : "Failed to upload attachment.",
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        error: "Attachment upload error",
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  function removePendingAttachment(id: string) {
    setPendingAttachments((prev) => prev.filter((a) => a.id !== id));
  }

  async function publishBatchForMessage(messageId: string, plan: SiteAgentPlan) {
    if (!canEdit) return;
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, publishingLive: true, error: null } : m)),
    );
    try {
      const pageIds = plan.pages.map((p) => p.pageId);
      await api.post(`/website/sites/${siteId}/agent/publish-batch`, {
        pageIds,
        message: `Website Agent: ${plan.explanation.slice(0, 120)}`,
      });
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? { ...m, publishingLive: false, publishedLive: true }
            : m,
        ),
      );
      onReloadPreview?.();
    } catch (err) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                publishingLive: false,
                error: err instanceof Error ? err.message : "Failed to publish changes live.",
              }
            : m,
        ),
      );
    }
  }

  async function escalateToDeveloper(messageId: string, promptText: string) {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, escalating: true } : m)),
    );
    try {
      const res = await api.post<{ ticketId: string; reportNumber: string; message: string }>(
        `/website/sites/${siteId}/agent/escalate`,
        {
          prompt: promptText || "Developer assistance requested from Website Builder Agent",
          pageId,
          reason: "Requested from Website Agent Chat",
        },
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? { ...m, escalating: false, escalatedTicketId: res.ticketId, escalatedReportNumber: res.reportNumber }
            : m,
        ),
      );
    } catch (err) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                escalating: false,
                error: err instanceof Error ? err.message : "Could not send developer request.",
              }
            : m,
        ),
      );
    }
  }

  // Tells the owner's Agent requests screen whether a plan was kept. Never
  // waited on and never shown: a failed report changes nothing for the person.
  function reportPlanOutcome(plan: SiteAgentPlan, outcome: "applied" | "failed") {
    if (!plan.requestId) return;
    const changes = plan.pages.reduce((sum, p) => sum + p.changes.length, 0) + (plan.structuralActions?.length ?? 0);
    void api.post(`/website/sites/${siteId}/agent/requests/${encodeURIComponent(plan.requestId)}/outcome`, { outcome, changes }).catch(() => undefined);
  }

  async function executePlan(messageId: string, plan: SiteAgentPlan, isAuto = false) {
    if (!canEdit) return;
    const kept = await runPlan(messageId, plan, isAuto);
    reportPlanOutcome(plan, kept === false ? "failed" : "applied");
  }

  async function runPlan(messageId: string, plan: SiteAgentPlan, isAuto: boolean): Promise<boolean | void> {
    try {
      // 1. Handle editor commands (undo / redo / discard)
      if (plan.editorCommand === "undo") {
        onUndo?.();
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === messageId
              ? {
                  ...msg,
                  applied: true,
                  autoApplied: isAuto,
                  requiresApproval: false,
                }
              : msg,
          ),
        );
        return;
      }

      if (plan.editorCommand === "redo") {
        onRedo?.();
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === messageId
              ? {
                  ...msg,
                  applied: true,
                  autoApplied: isAuto,
                  requiresApproval: false,
                }
              : msg,
          ),
        );
        return;
      }

      if (plan.editorCommand === "discard") {
        onDiscardDraft?.();
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === messageId
              ? {
                  ...msg,
                  applied: true,
                  autoApplied: isAuto,
                  requiresApproval: false,
                }
              : msg,
          ),
        );
        return;
      }

      // 2. Handle structural actions (remove / duplicate / move before or after)
      //
      // Each is saved before the field edits below are sent, and the revision
      // it saved is the one those edits go against — the plan's own is a
      // revision behind by then, and the server refuses a stale plan whole.
      const revisedHere = new Map<string, number>();
      if (plan.structuralActions && plan.structuralActions.length > 0) {
        for (const action of plan.structuralActions) {
          if (action.pageId === pageId && onStructureAction) {
            await onStructureAction(action.kind, action.fieldId, action.targetId);
          } else {
            const saved = await api.post<{ revision?: number }>(`/website/pages/${action.pageId}/structure`, {
              kind: action.kind,
              fieldId: action.fieldId,
              targetId: action.targetId,
            });
            if (typeof saved?.revision === "number") revisedHere.set(action.pageId, saved.revision);
          }
        }
      }

      // 3. Apply field/style/link/background changes (filtering out any unchecked fields)
      const excludedSet = new Set(excludedFieldsByMsg[messageId] ?? []);
      const filteredPages = plan.pages
        .map((p) => {
          if (excludedSet.size === 0) return p;
          const keptChanges = p.changes.filter((c) => !excludedSet.has(`${p.pageId}:${c.fieldId}`));
          const keptFieldIds = new Set(keptChanges.map((c) => c.fieldId));
          const keptEdits = Object.fromEntries(
            Object.entries(p.edits).filter(([fid]) => keptFieldIds.has(fid)),
          );
          return {
            ...p,
            changes: keptChanges,
            edits: keptEdits,
          };
        })
        .filter((p) => p.changes.length > 0);

      // A whole-page rewrite (an inserted section) goes back exactly as the
      // server sent it: each entry carries a signature over its HTML and label,
      // and an entry rebuilt from its fields would arrive unsigned and be
      // refused. Never map these to `{ html, label }`.
      const documentHtmlUpdates = plan.documentHtmlUpdates;
      const hasDocumentUpdates = Boolean(documentHtmlUpdates && Object.keys(documentHtmlUpdates).length > 0);

      let result: SiteAgentApplyResult | null = null;
      if (filteredPages.length > 0 || hasDocumentUpdates) {
        const currentPagePlan = filteredPages.find((p) => p.pageId === pageId);
        // The open page is saved by the editor itself, unless the server has to
        // write it whole (an inserted section). Sending it to the apply route as
        // well put two writers on one revision, and one was always refused.
        const savedHere = Boolean(persistEdits && currentPagePlan && !documentHtmlUpdates?.[pageId]);
        if (savedHere) await persistEdits!(currentPagePlan!.edits);
        const serverPages = savedHere ? filteredPages.filter((p) => p.pageId !== pageId) : filteredPages;

        if (serverPages.length > 0 || hasDocumentUpdates) {
          // A whole-page rewrite replaces the page, so it is always sent at the
          // plan's revision; other pages go at theirs, or at the one a layout
          // change just above moved them to.
          const pageRevisions = Object.fromEntries(
            plan.pages
              .filter((p) => serverPages.some((kept) => kept.pageId === p.pageId) || Boolean(documentHtmlUpdates?.[p.pageId]))
              .map((p) => [
                p.pageId,
                documentHtmlUpdates?.[p.pageId]
                  ? p.draftRevision
                  : p.pageId === pageId && draftRevision
                    ? draftRevision()
                    : revisedHere.get(p.pageId) ?? p.draftRevision,
              ]),
          );
          result = await api.post<SiteAgentApplyResult>(
            `/website/sites/${siteId}/agent/apply`,
            {
              pageRevisions,
              plan: {
                explanation: plan.explanation,
                pages: serverPages,
                ...(hasDocumentUpdates ? { documentHtmlUpdates } : {}),
              },
            },
          );

          // The server wrote the open page (a host with no editor of its own,
          // or a whole-page rewrite), so reload it rather than save over it.
          if (documentHtmlUpdates?.[pageId] || serverPages.some((p) => p.pageId === pageId)) {
            if (currentPagePlan && !documentHtmlUpdates?.[pageId]) onApplyLocalEdits(currentPagePlan.edits);
            onReloadPreview?.();
          }
        }

        // If any edit references an uploaded site asset (/assets/dw/...), reload preview so embedded assets render immediately
        const usesUploadedAsset = filteredPages.some((p) =>
          p.changes.some((c) => c.after.includes("/assets/dw/")),
        );
        if (usesUploadedAsset) {
          onReloadPreview?.();
        }
      }

      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === messageId
            ? {
                ...msg,
                applied: true,
                autoApplied: isAuto,
                requiresApproval: false,
                applyResult:
                  result ?? {
                    appliedPages: filteredPages.length || 1,
                    totalChanges:
                      filteredPages.reduce((acc, p) => acc + p.changes.length, 0) ||
                      (plan.structuralActions?.length ?? 1),
                    results: [],
                  },
              }
            : msg,
        ),
      );
    } catch (err) {
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === messageId
            ? {
                ...msg,
                error: err instanceof Error ? err.message : "Failed to apply changes.",
              }
            : msg,
        ),
      );
      return false;
    }
  }

  async function sendMessage(textToSend?: string) {
    const rawText = (textToSend ?? input).trim();
    const attachmentsToSend = [...pendingAttachments];

    // Allow sending if user typed a prompt OR attached a file
    const text =
      rawText ||
      (attachmentsToSend.length > 0
        ? attachmentsToSend[0].kind === "image"
          ? "Replace my background with this image"
          : "Let this button link to this file"
        : "");

    if (!text || isPending) return;

    const userMsgId = `user-${Date.now()}`;
    const userMsg: ChatMessage = {
      id: userMsgId,
      sender: "user",
      text,
      attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
      timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    };

    // What each reply did, not only what it said: "make it bigger" after a
    // change means the element changed, and a tapped answer means the question.
    const said = (m: ChatMessage) => {
      const changes = m.plan?.pages.flatMap((p) => p.changes.map((c) => `${c.label} ${c.property} → ${c.after}`.slice(0, 80))) ?? [];
      const blocks = m.plan?.structuralActions?.map((a) => `${a.kind} ${a.label}`) ?? [];
      return [
        m.text.slice(0, 500),
        changes.length || blocks.length ? `[Changed: ${[...blocks, ...changes].slice(0, 6).join("; ")}${m.applied ? "" : " (not applied yet)"}]` : "",
        m.options?.length ? `[Offered: ${m.options.join(" | ")}]` : "",
      ].filter(Boolean).join(" ").slice(0, 1_200);
    };
    const recentHistory = messages
      .filter((m) => m.id !== "welcome")
      .slice(-8)
      .map((m) => ({
        role: (m.sender === "user" ? "user" : "assistant") as "user" | "assistant",
        text: m.sender === "user" ? m.text.slice(0, 600) : said(m),
        // One page's targets, named with their page, so "make it bigger" never
        // reaches for an element on another page.
        targetPageId: m.plan?.pages[0]?.pageId,
        targetFieldIds: m.plan?.pages[0]?.changes.map((c) => c.fieldId).slice(0, 10),
      }));

    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setPendingAttachments([]);
    setIsPending(true);

    try {
      // Plans are made against the page as saved, so typing still waiting for
      // the autosave is saved first.
      if (persistEdits) await persistEdits({});
      const plan = await api.post<SiteAgentPlan>(`/website/sites/${siteId}/agent/plan`, {
        action: "instruction",
        prompt: text,
        pageId,
        selectedFieldId,
        edits,
        attachments: attachmentsToSend,
        history: recentHistory,
      });

      const hasActionableChanges =
        plan.summary.totalChanges > 0 ||
        (plan.structuralActions?.length ?? 0) > 0 ||
        Boolean(plan.editorCommand);

      const needsApproval = shouldPlanRequireApproval(plan, permissionMode);
      const agentMsgId = `agent-${Date.now()}`;

      const agentMsg: ChatMessage = {
        id: agentMsgId,
        sender: "agent",
        text: plan.explanation || "I've analyzed your website and prepared the requested update.",
        userPrompt: text,
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        plan: hasActionableChanges ? plan : null,
        routed: plan.routing ? { level: plan.routing.level, sentence: plan.routing.sentence, model: plan.model, credits: plan.credits, skills: plan.skills } : null,
        requiresApproval: needsApproval,
        options: plan.options?.length ? plan.options : undefined,
        suggestions: plan.suggestions?.length ? plan.suggestions : undefined,
        findings: plan.findings?.length ? plan.findings : undefined,
      };

      setMessages((prev) => [...prev, agentMsg]);

      // Auto-apply immediately when approval is not required!
      if (hasActionableChanges && !needsApproval && canEdit) {
        await executePlan(agentMsgId, plan, true);
      }
    } catch (err) {
      const errorMsg: ChatMessage = {
        id: `err-${Date.now()}`,
        sender: "agent",
        text:
          err instanceof Error
            ? err.message
            : "I couldn't process that request. Please try again.",
        userPrompt: text,
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        error: "Failed to generate plan",
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      setIsPending(false);
    }
  }

  const currentModeInfo =
    PERMISSION_MODES.find((m) => m.id === permissionMode) ?? PERMISSION_MODES[1];

  const attachmentQuickPrompts = pendingAttachments.some((a) => a.kind === "image")
    ? [
        "Replace my background with this image",
        "Set hero background to this image",
        "Replace selected image with this photo",
        "Let this button link to this file",
      ]
    : [
        "Let this button link to this file",
        "Link main CTA button to download this file",
        "Update selected link to this file",
      ];
  // Answer buttons and suggestions belong to the latest reply only: tapping an
  // old one would answer a question the page has moved on from.
  const latestAgentId = [...messages].reverse().find((m) => m.sender === "agent")?.id;

  return (
    <>
      {/* -------------------------------------------------------------
          1. Floating Action Icon (Stacked with rounded shapes around it)
          ------------------------------------------------------------- */}
      {!docked && <div className="fixed bottom-6 right-6 z-[9999] print:hidden select-none">
        <div className="relative flex items-center justify-center group">
          {/* Outermost stacked rounded shape (soft blue halo ring) */}
          <div
            className={`absolute -inset-2.5 rounded-3xl bg-blue/20 ring-1 ring-blue/30 transition-all duration-300 pointer-events-none ${
              isOpen
                ? "scale-105 opacity-100"
                : "group-hover:scale-110 group-hover:opacity-100 opacity-70"
            }`}
          />

          {/* Middle stacked rounded shape (offset card layer) */}
          <div
            className={`absolute -inset-1 rounded-2xl border-2 border-line bg-white shadow-md transition-all duration-300 pointer-events-none ${
              isOpen
                ? "rotate-6 scale-100"
                : "-rotate-3 group-hover:-rotate-6 group-hover:scale-105"
            }`}
          />

          {/* Floating hover hint badge */}
          {!isOpen && (
            <div className="pointer-events-none absolute right-full mr-3 hidden sm:flex items-center gap-1.5 rounded-full border border-line bg-white/95 px-3 py-1 text-xs font-medium text-ink shadow-lift backdrop-blur-xs transition-all duration-200 opacity-0 -translate-x-2 group-hover:opacity-100 group-hover:translate-x-0 whitespace-nowrap">
              <SparkIcon className="h-3.5 w-3.5 text-blue fill-blue" />
              <span>Builder Agent</span>
              <span className="rounded-full bg-cream px-1.5 py-0.2 text-[10px] text-muted">
                {currentModeInfo.shortLabel}
              </span>
            </div>
          )}

          {/* Innermost primary button (Accessible high-contrast palette) */}
          <button
            type="button"
            aria-label={
              isOpen ? "Close Website Builder Agent" : "Open Website Builder Agent Chat"
            }
            aria-expanded={isOpen}
            onClick={() => setIsOpen((prev) => !prev)}
            className="relative flex h-14 w-14 items-center justify-center rounded-2xl bg-ink text-white shadow-2xl transition-all duration-200 hover:scale-105 active:scale-95 focus:outline-none focus:ring-4 focus:ring-blue/40"
          >
            {isOpen ? (
              <svg
                className="h-6 w-6 stroke-current"
                fill="none"
                viewBox="0 0 24 24"
                strokeWidth="2.2"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            ) : (
              <div className="relative flex items-center justify-center">
                <SparkIcon className="h-7 w-7 text-white fill-white" />
                <span className="absolute -top-1.5 -right-1.5 flex h-3 w-3">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-positive opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-3 w-3 bg-positive border-2 border-ink"></span>
                </span>
              </div>
            )}
          </button>
        </div>
      </div>}

      {/* -------------------------------------------------------------
          2. Chat Window Interface (With Autonomy Icon, Undo/Redo, & Attachments)
          ------------------------------------------------------------- */}
      {isOpen && (
        <div
          role="dialog"
          aria-label="Website Builder Agent Chat"
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer.files?.length) {
              void handleFilesSelected(e.dataTransfer.files);
            }
          }}
          className={`dx-chat${docked ? " docked" : ""}${anchor ? " at-dock" : ""}`}
          style={anchor ? { left: anchor.left, bottom: anchor.bottom, right: "auto" } : undefined}
        >
          {/* Header */}
          <header className="dx-chat-h">
            <span className="dx-bot"><SparkIcon className="h-4 w-4 fill-white text-white" /></span>
            <div className="dx-chat-t">
              <b>Builder agent</b>
              <span className="dx-live"><span className="dx-dot" />Can see this page{fieldLabel ? ` · ${fieldLabel}` : ""}</span>
            </div>
            <button
              type="button"
              onClick={() => setShowPermissionMenu((v) => !v)}
              title={`Autonomy: ${currentModeInfo.label}. Choose when the agent asks before changing things.`}
              aria-label={`Autonomy: ${currentModeInfo.label}`}
              className="dx-ib"
            >
              <PermissionModeIcon mode={permissionMode} className="h-4 w-4" />
            </button>
            <button type="button" className="dx-ib" title="New chat" aria-label="New chat" onClick={() => setMessages([initialWelcomeMessage])}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M20 11a8 8 0 10-2.3 5.7M20 4v7h-7" /></svg>
            </button>
            <button type="button" className="dx-ib" title="Close" aria-label="Close chat" onClick={() => setIsOpen(false)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>

            {/* Permission / Autonomy Mode Popover Drawer */}
            {showPermissionMenu && (
              <div className="absolute left-3 right-3 top-full mt-1.5 z-50 rounded-2xl border border-line bg-white p-3 shadow-2xl">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-ink">
                    Agent Edit & Permission Mode
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowPermissionMenu(false)}
                    className="rounded-lg px-2 py-0.5 text-[11px] font-medium text-muted hover:bg-sunken hover:text-ink transition"
                  >
                    Done
                  </button>
                </div>
                <div className="space-y-1.5">
                  {PERMISSION_MODES.map((m) => {
                    const active = m.id === permissionMode;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => selectPermissionMode(m.id)}
                        className={`flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left transition ${
                          active
                            ? "border-2 border-blue bg-sunken shadow-xs"
                            : "border-line bg-white hover:border-blue hover:bg-sunken"
                        }`}
                      >
                        <div
                          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                            active ? "bg-blue text-white" : "bg-sunken text-ink border border-line"
                          }`}
                        >
                          <PermissionModeIcon mode={m.id} className="h-3.5 w-3.5" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-ink">{m.label}</span>
                            {active && (
                              <span className="shrink-0 rounded-full bg-blue px-2 py-0.5 text-[10px] font-semibold text-white">
                                Active
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[11px] leading-snug text-muted">
                            {m.description}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2 rounded-lg border border-warn/30 bg-warn/15 px-2.5 py-1.5 text-[10px] text-warn-text">
                  <strong>Safety Guard:</strong> Deleting sections or replacing entire text blocks will always ask for your confirmation first.
                </div>
              </div>
            )}
          </header>

          {/* Messages Area */}
          <div className="dx-msgs">
            {messages.length === 1 && messages[0].id === "welcome" && (
              <div className="dx-hello">
                <span className="dx-bot big"><SparkIcon className="h-5 w-5 fill-white text-white" /></span>
                <b>What should we change?</b>
                <p>Describe it in plain words. I'll make the edit as a draft you can review.</p>
                <div className="dx-sugg">
                  {[
                    ["Review this page", "What to fix first"],
                    ["Make the hero more inviting", "Words and style"],
                    ["Make the headings fade in as I scroll", "Animation"],
                    ["Fix my SEO", "Title, description, alt text"],
                  ].map(([prompt, hint]) => (
                    <button key={prompt} type="button" disabled={isPending || !canEdit} onClick={() => void sendMessage(prompt)}>
                      {prompt}<span>{hint}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.filter((msg) => !(messages.length === 1 && msg.id === "welcome")).map((msg) => (
              <div
                key={msg.id}
                className={`dx-msg${msg.sender === "user" ? " me" : ""}`}
              >
                {msg.sender !== "user" && <span className="dx-bot sm"><SparkIcon className="h-3 w-3 fill-white text-white" /></span>}
                <div className="dx-bub">
                  {/* User Message Attachments Preview */}
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {msg.attachments.map((att) =>
                        att.kind === "image" ? (
                          <div
                            key={att.id}
                            className="flex items-center gap-1.5 rounded-lg bg-white/15 p-1 pr-2 text-[11px]"
                          >
                            <img
                              src={att.previewUrl || att.url}
                              alt={att.filename}
                              className="h-8 w-8 rounded object-cover bg-white"
                            />
                            <span className="max-w-[130px] truncate">{att.filename}</span>
                          </div>
                        ) : (
                          <div
                            key={att.id}
                            className="flex items-center gap-1.5 rounded-lg bg-white/15 px-2 py-1 text-[11px]"
                          >
                            <span className="rounded bg-white/20 px-1 py-0.5 font-mono text-[9px] uppercase">
                              {att.filename.split(".").pop() || "FILE"}
                            </span>
                            <span className="max-w-[140px] truncate">{att.filename}</span>
                          </div>
                        ),
                      )}
                    </div>
                  )}

                  <p className="whitespace-pre-wrap">{msg.text}</p>
                  {msg.findings && msg.findings.length > 0 && (
                    <ul className="dx-findings" aria-label="What the review found">
                      {msg.findings.map((finding, idx) => (
                        <li key={idx} className={finding.severity}>
                          <div><b>{finding.title}</b><span>{finding.detail}</span></div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {msg.options && msg.id === latestAgentId && !isPending && (
                    <div className="dx-chips ask" role="group" aria-label="Answers">
                      {msg.options.map((option) => (
                        <button key={option} type="button" disabled={!canEdit} onClick={() => void sendMessage(option)}>{option}</button>
                      ))}
                    </div>
                  )}
                  {msg.routed && (
                    <p className="mt-1.5 text-[11px] leading-snug text-muted" title={msg.routed.sentence}>
                      {msg.routed.skills?.length ? `${msg.routed.skills.join(" + ")} · ` : ""}{strengthOf(msg.routed.level) ?? msg.routed.level} strength · free models first{msg.routed.model ? ` · answered by ${msg.routed.model}` : ""}
                      {msg.routed.credits !== undefined ? ` · ${msg.routed.credits} ${msg.routed.credits === 1 ? "credit" : "credits"}` : ""}
                    </p>
                  )}
                  {/* Out of credits: the way to more, one click away. */}
                  {msg.sender === "agent" && /out of AI credits/.test(msg.text) && (
                    <Link to="/website/balance" className="mt-2 inline-block text-xs font-semibold text-blue underline underline-offset-2">Buy AI credits →</Link>
                  )}

                  {/* Plan Proposal / Auto-Execution Card */}
                  {msg.plan && (
                    <div className="mt-3 overflow-hidden rounded-xl border border-line bg-white p-3 text-ink shadow-xs">
                      <div className="flex items-center justify-between border-b border-line pb-2 mb-2 gap-2">
                        <span className="font-semibold text-xs text-blue">
                          {msg.plan.actionKind === "review"
                            ? `Proposed fixes: ${msg.plan.summary.totalChanges}`
                            : msg.plan.structuralActions?.length
                            ? `Structure Action (${msg.plan.structuralActions.length})`
                            : msg.plan.editorCommand
                              ? `Editor Command: ${msg.plan.editorCommand.toUpperCase()}`
                              : `Changes: ${msg.plan.summary.totalChanges} across ${msg.plan.summary.affectedPages} page${
                                  msg.plan.summary.affectedPages === 1 ? "" : "s"
                                }`}
                        </span>
                        {msg.requiresApproval && !msg.applied && (
                          <span className="rounded-full bg-warn/15 px-2 py-0.5 text-[10px] font-semibold text-warn-text border border-warn/30">
                            Approval Required
                          </span>
                        )}
                      </div>

                      {/* Approval Reason Alert Banner */}
                      {msg.requiresApproval &&
                        !msg.applied &&
                        msg.plan.approvalReasons &&
                        msg.plan.approvalReasons.length > 0 && (
                          <div className="mb-2.5 rounded-lg border border-warn/30 bg-warn/10 p-2 text-[11px] text-warn-text">
                            <div className="font-semibold flex items-center gap-1.5 text-warn-text">
                              <IconAlertCircle size={14} className="text-warn shrink-0" />
                              <span>Permission Requested:</span>
                            </div>
                            <ul className="mt-1 list-disc pl-4 space-y-0.5 text-[10px]">
                              {msg.plan.approvalReasons.map((reason, idx) => (
                                <li key={idx}>{reason}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                      {/* Structural Actions Summary */}
                      {msg.plan.structuralActions && msg.plan.structuralActions.length > 0 && (
                        <div className="mb-2 space-y-1">
                          {msg.plan.structuralActions.map((sa, idx) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between rounded-lg bg-sunken px-2.5 py-1.5 text-[11px]"
                            >
                              <span className="font-medium text-ink inline-flex items-center gap-1.5">
                                {sa.kind === "remove" ? (
                                  <>
                                    <IconTrash size={12} className="text-rose-600 shrink-0" />
                                    <span>Delete section/element</span>
                                  </>
                                ) : sa.kind === "duplicate" ? (
                                  <>
                                    <IconCopy size={12} className="text-blue shrink-0" />
                                    <span>Duplicate section/element</span>
                                  </>
                                ) : (
                                  <>
                                    <IconMove size={12} className="text-muted shrink-0" />
                                    <span>Move {sa.kind}</span>
                                  </>
                                )}
                              </span>
                              <span className="text-[10px] text-muted truncate max-w-[140px]">
                                {sa.label}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Summary of affected pages with per-field selection checkboxes */}
                      {msg.plan.pages.length > 0 && (
                        <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
                          {msg.plan.pages.map((p) => (
                            <div key={p.pageId} className="rounded-lg bg-sunken p-2 text-[11px]">
                              <div className="font-semibold text-ink">{p.pageTitle}</div>
                              {/* An inserted section arrives as one signed page rewrite, so its
                                  fields are listed, not ticked: unticking them used to change nothing. */}
                              {msg.plan?.documentHtmlUpdates?.[p.pageId] && (
                                <p className="mt-1 text-[10px] text-muted">The new section is added whole; change its words on the page afterwards.</p>
                              )}
                              <div className="mt-1 space-y-1">
                                {p.changes.slice(0, 6).map((c, i) => {
                                  const isChecked = !(excludedFieldsByMsg[msg.id] ?? []).includes(
                                    `${p.pageId}:${c.fieldId}`,
                                  );
                                  return (
                                    <div key={i}>
                                    <label
                                      className="flex items-center justify-between text-muted text-[10px] gap-2 cursor-pointer select-none"
                                    >
                                      <span className="flex items-center gap-1.5 min-w-0 truncate">
                                        {!msg.applied && !msg.plan?.documentHtmlUpdates?.[p.pageId] && (
                                          <input
                                            type="checkbox"
                                            checked={isChecked}
                                            onChange={() =>
                                              toggleFieldSelection(msg.id, p.pageId, c.fieldId)
                                            }
                                            className="h-3 w-3 rounded border-line text-blue focus:ring-blue/30"
                                          />
                                        )}
                                        <span className="truncate">
                                          {c.label} ({c.property})
                                        </span>
                                      </span>
                                      <span className="truncate max-w-[140px] font-mono text-ink">
                                        {c.after || "(cleared)"}
                                      </span>
                                    </label>
                                    {c.reason && <p className="dx-reason">{c.reason}</p>}
                                    </div>
                                  );
                                })}
                                {p.changes.length > 6 && (
                                  <span className="text-[10px] text-muted">
                                    +{p.changes.length - 6} more
                                  </span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Action / Approval / Escalation Footer */}
                      {msg.plan.actionKind === "escalation" || msg.plan.escalation ? (
                        <div className="mt-3 rounded-xl border border-warn/30 bg-warn/10 p-3 text-ink">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 font-bold text-xs text-warn-text">
                              <IconFileText size={14} className="text-warn-text shrink-0" />
                              <span>Developer help requested</span>
                              {msg.plan.escalation?.reportNumber && (
                                <span className="rounded bg-warn px-1.5 py-0.5 text-[10px] font-mono text-white">
                                  #{msg.plan.escalation.reportNumber}
                                </span>
                              )}
                            </div>
                            <span className="rounded-full bg-warn-line px-2 py-0.5 text-[10px] font-semibold text-warn-text">
                              Sent
                            </span>
                          </div>
                          <p className="mt-1.5 text-[11px] text-warn-text leading-relaxed">
                            A DakyXTech developer has your request, with the page and element you were on, and will get back to you.
                          </p>
                        </div>
                      ) : !msg.applied ? (
                        <div className="mt-3 flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => msg.plan && executePlan(msg.id, msg.plan, false)}
                            className={`rounded-xl px-3 py-1.5 text-xs font-semibold text-white transition active:scale-95 ${
                              msg.plan.riskLevel === "high"
                                ? "bg-danger-text hover:opacity-90"
                                : "bg-ink hover:bg-ink/90"
                            }`}
                          >
                            {msg.requiresApproval
                              ? "Approve & Apply Changes"
                              : "Apply to drafts"}
                          </button>
                        </div>
                      ) : (
                        <div className="mt-2.5 space-y-2">
                          <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-positive-text">
                            <span className="inline-flex items-center gap-1.5">
                              <IconCheck />
                              <span>{msg.autoApplied ? "Auto-applied" : "Approved & applied"} to drafts</span>
                            </span>
                            <div className="flex items-center gap-1.5">
                              {onUndo && (
                                <button
                                  type="button"
                                  onClick={onUndo}
                                  className="inline-flex items-center gap-1 rounded-lg border border-line bg-cream px-2 py-0.5 text-[10px] font-semibold text-ink hover:bg-sunken transition"
                                >
                                  <IconUndo size={12} />
                                  <span>Undo</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {msg.plan.pages.length > 0 && !canPublish && !msg.publishedLive && (
                            <p className="rounded-lg border border-line bg-sunken px-2.5 py-1.5 text-[10px] text-muted">
                              Publishing these pages needs publishing access on this website. Apply the changes as drafts and ask somebody who can publish.
                            </p>
                          )}
                          {msg.plan.pages.length > 0 && (canPublish || msg.publishedLive) && (
                            <div className="flex items-center justify-between rounded-lg border border-line bg-sunken px-2.5 py-1.5">
                              {msg.publishedLive ? (
                                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-positive-text">
                                  <IconUploadCloud size={13} />
                                  {/* A commit, not a live page: the host still has to rebuild. */}
                                  <span>Sent to {siteName}. It goes live once the host has rebuilt the site.</span>
                                </span>
                              ) : (
                                <>
                                  <span className="text-[10px] text-muted">
                                    Ready to push live ({msg.plan.pages.length} page
                                    {msg.plan.pages.length === 1 ? "" : "s"})
                                  </span>
                                  <button
                                    type="button"
                                    disabled={msg.publishingLive}
                                    onClick={() =>
                                      msg.plan && void publishBatchForMessage(msg.id, msg.plan)
                                    }
                                    className="rounded-lg bg-blue px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-blue-light transition disabled:opacity-50"
                                  >
                                    {msg.publishingLive
                                      ? "Publishing…"
                                      : `Publish All (${msg.plan.pages.length})`}
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {msg.error && (
                        <p className="mt-2 text-[11px] text-danger-text">{msg.error}</p>
                      )}
                    </div>
                  )}

                  {/* "Let us help": a developer takes over when the agent could not do it, or the person would rather a human did. */}
                  {msg.sender === "agent" &&
                    msg.id !== "welcome" &&
                    msg.plan?.actionKind !== "escalation" &&
                    !msg.plan?.escalation &&
                    (!msg.plan || Boolean(msg.error)) && (
                      <div className="mt-2.5 rounded-xl border border-line bg-white p-2.5 text-ink shadow-2xs">
                        {msg.escalatedTicketId ? (
                          <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-positive-text">
                            <IconCheck />
                            <span>Request sent{msg.escalatedReportNumber ? ` (#${msg.escalatedReportNumber})` : ""}. A DakyXTech developer can see this page and what you asked, and will get back to you.</span>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] text-muted">
                              Need a developer's help? Let us help.
                            </span>
                            <button
                              type="button"
                              disabled={msg.escalating}
                              onClick={() =>
                                void escalateToDeveloper(
                                  msg.id,
                                  msg.userPrompt || msg.text,
                                )
                              }
                              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line bg-sunken px-2.5 py-1 text-[10px] font-semibold text-ink hover:border-warn hover:text-warn-text transition disabled:opacity-50"
                            >
                              <IconMessageSquare size={12} />
                              <span>{msg.escalating ? "Sending…" : "Request developer help"}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  {msg.suggestions && msg.id === latestAgentId && !isPending && (
                    <div className="dx-chips" role="group" aria-label="Suggested next steps">
                      {msg.suggestions.map((suggestion) => (
                        <button key={suggestion} type="button" disabled={!canEdit} onClick={() => void sendMessage(suggestion)}>{suggestion}</button>
                      ))}
                    </div>
                  )}
                </div>

              </div>
            ))}

            {isPending && (
              <div className="dx-msg" aria-label="Working on your website">
                <span className="dx-bot sm"><SparkIcon className="h-3 w-3 fill-white text-white" /></span>
                <div className="dx-bub dx-typing"><i /><i /><i /></div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Pending Attachments Strip (when user attaches an image or document) */}
          {pendingAttachments.length > 0 && (
            <div className="flex flex-none items-center gap-2 overflow-x-auto border-t border-line bg-sunken px-3 py-2">
              {pendingAttachments.map((att) => (
                <div
                  key={att.id}
                  className="flex shrink-0 items-center gap-2 rounded-xl border border-line bg-white p-1.5 pr-2 shadow-2xs"
                >
                  {att.kind === "image" ? (
                    <img
                      src={att.previewUrl || att.url}
                      alt={att.filename}
                      className="h-8 w-8 rounded-lg object-cover border border-line"
                    />
                  ) : (
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue/15 text-[10px] font-bold uppercase text-blue">
                      {att.filename.split(".").pop() || "DOC"}
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="max-w-[120px] truncate text-[11px] font-medium text-ink">
                      {att.filename}
                    </div>
                    <div className="text-[9px] text-muted">
                      {att.kind === "image" ? "Image ready" : "File ready to link"}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removePendingAttachment(att.id)}
                    title="Remove attachment"
                    className="ml-1 flex h-5 w-5 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-ink transition"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Quick Prompts Bar — only for an attachment waiting to be used. */}
          {pendingAttachments.length > 0 && <div className="flex flex-none items-center gap-1.5 overflow-x-auto border-t border-line bg-sunken px-3 py-2">
            <span className="text-[10px] font-semibold text-muted shrink-0">
              {pendingAttachments.length > 0 ? "With file:" : "Try:"}
            </span>
            {attachmentQuickPrompts.map((promptText) => (
              <button
                key={promptText}
                type="button"
                onClick={() => void sendMessage(promptText)}
                disabled={isPending || isUploading}
                className="shrink-0 rounded-full border border-line bg-white px-2.5 py-0.5 text-[11px] text-muted hover:border-blue hover:bg-sunken hover:text-ink transition disabled:opacity-50"
              >
                {promptText}
              </button>
            ))}
          </div>}

          {/* Chat Input Bar */}
          <div className="dx-composer">
            {fieldLabel && (
              <div className="dx-ctxchip">
                Working on: {fieldLabel}
                {onClearSelection && (
                  <button type="button" aria-label="Stop working on this element" onClick={onClearSelection}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                  </button>
                )}
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage();
              }}
              className="dx-chatform"
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,.zip,.mp4,.mp3"
                onChange={(e) => {
                  if (e.target.files?.length) void handleFilesSelected(e.target.files);
                }}
                className="hidden"
              />
              <textarea
                ref={inputRef}
                rows={1}
                value={input}
                maxLength={MAX_PROMPT_LENGTH}
                aria-label="Message the builder agent"
                onChange={(e) => {
                  setInput(e.target.value);
                  e.target.style.height = "auto";
                  e.target.style.height = `${e.target.scrollHeight}px`;
                }}
                onPaste={(e) => {
                  if (e.clipboardData?.files?.length) {
                    e.preventDefault();
                    void handleFilesSelected(e.clipboardData.files);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                disabled={isPending}
                placeholder={pendingAttachments.length > 0 ? "Tell me what to do with this file…" : "Ask for a change…"}
              />
              <div className="dx-cbar">
                <button
                  type="button"
                  className="dx-ib"
                  disabled={isPending || isUploading || !canEdit}
                  onClick={() => fileInputRef.current?.click()}
                  title="Attach an image or file"
                  aria-label="Attach an image or file"
                >
                  {isUploading ? (
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-blue border-t-transparent" />
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="M21 16l-5-5-9 9" /></svg>
                  )}
                </button>
                <span className="dx-hint" aria-live="polite">
                  {input.length > MAX_PROMPT_LENGTH - 500
                    ? `${input.length.toLocaleString("en-GB")} of ${MAX_PROMPT_LENGTH.toLocaleString("en-GB")} characters`
                    : "Changes land as a draft"}
                </span>
                <button
                  type="submit"
                  className="dx-send"
                  disabled={isPending || isUploading || (!input.trim() && pendingAttachments.length === 0)}
                  title="Send (Enter)"
                  aria-label="Send"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
