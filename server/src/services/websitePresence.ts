import { prisma } from "../lib/prisma.js";
const PALETTE = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#ea580c", "#4f46e5"];
function pickColor(id: string) {
  let hash = 0;
  for (const character of id) hash = (hash << 5) - hash + character.charCodeAt(0);
  return PALETTE[Math.abs(hash) % PALETTE.length];
}
/** Presence is shared by API replicas. Revision checks remain the write boundary. */
export async function recordPresence(pageId: string, user: { id: string; name?: string | null; email?: string | null }, sessionId = "legacy", fieldId: string | null = null) {
  const name = user.name?.trim() || user.email?.split("@")[0] || "Editor";
  await prisma.siteEditorPresence.upsert({ where: { pageId_userId_sessionId: { pageId, userId: user.id, sessionId } },
    create: { pageId, userId: user.id, sessionId, name, fieldId }, update: { name, fieldId, updatedAt: new Date() } });
  const cutoff = new Date(Date.now() - 45_000);
  await prisma.siteEditorPresence.deleteMany({ where: { updatedAt: { lt: cutoff } } });
  const entries = await prisma.siteEditorPresence.findMany({ where: { pageId, userId: { not: user.id }, updatedAt: { gte: cutoff } }, orderBy: { updatedAt: "desc" }, take: 50 });
  const unique = new Map<string, typeof entries[number]>();
  for (const entry of entries) if (!unique.has(entry.userId)) unique.set(entry.userId, entry);
  return [...unique.values()].map(entry => ({ userId: entry.userId, name: entry.name, fieldId: entry.fieldId, color: pickColor(entry.userId), lastSeenAt: entry.updatedAt.getTime() }));
}
export async function removePresence(pageId: string, userId: string, sessionId = "legacy") {
  await prisma.siteEditorPresence.deleteMany({ where: { pageId, userId, sessionId } });
}
