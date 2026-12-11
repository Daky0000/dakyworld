import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { mailerConfigured, sendMail } from "../lib/mailer.js";
import { brandedNotice } from "./transactionalEmail.js";
import { signInBaseFor } from "./accountAccess.js";
import { websiteCapabilities } from "./websiteAccess.js";
import { WITH_ACCESS, effectivePermissions } from "../lib/accessRoles.js";

export async function queuePublishNotifications(people: Array<{ id: string }>, subject: string, paragraph: string, pageId: string, eventId: string) {
  for (const person of people) await prisma.publishNotification.upsert({ where: { id: `${eventId}:${person.id}` }, update: {}, create: { id: `${eventId}:${person.id}`, eventId, userId: person.id, pageId, subject, paragraph } });
  return people.length;
}

/** Notifications survive provider outages; recipient permissions are checked again at delivery. */
export async function processPublishNotifications(now = new Date()) {
  if (!await mailerConfigured()) return;
  const jobs = await prisma.publishNotification.findMany({ where: { deliveredAt: null, cancelledAt: null, nextTryAt: { lte: now } }, orderBy: { createdAt: "asc" }, take: 20 });
  for (const job of jobs) {
    const leaseOwner = randomUUID();
    const claim = await prisma.publishNotification.updateMany({ where: { id: job.id, deliveredAt: null, cancelledAt: null, nextTryAt: { lte: now } }, data: { leaseOwner, nextTryAt: new Date(Date.now() + 300_000), attempts: { increment: 1 } } });
    if (!claim.count) continue;
    const where = { id: job.id, leaseOwner, deliveredAt: null };
    try {
      const [person, page] = await Promise.all([
        prisma.user.findUnique({ where: { id: job.userId }, include: WITH_ACCESS }),
        prisma.sitePage.findUnique({ where: { id: job.pageId }, select: { siteId: true } }),
      ]);
      if (person?.active && page) {
        const member = await prisma.siteMember.findUnique({ where: { siteId_userId: { siteId: page.siteId, userId: person.id } } });
        const capabilities = websiteCapabilities({ id: person.id, active: person.active, external: Boolean(person.accessRole?.external), superAdmin: Boolean(person.accessRole?.superAdmin), permissions: effectivePermissions(person), deniedPermissions: person.deniedPermissions }, member?.role ?? null);
        if (capabilities.view) {
          const link = `${await signInBaseFor(person.id)}/website/pages/${job.pageId}`;
          const { html, text } = await brandedNotice({ greeting: person.name.split(" ")[0] || "there", paragraphs: [job.paragraph], action: { label: "Open the page", url: link } });
          await sendMail({ to: person.email, toName: person.name, subject: job.subject, html, text, category: "website:publish-request" });
        } else {
          await prisma.publishNotification.updateMany({ where, data: { cancelledAt: new Date(), leaseOwner: null } });
          continue;
        }
      } else {
        await prisma.publishNotification.updateMany({ where, data: { cancelledAt: new Date(), leaseOwner: null } });
        continue;
      }
      await prisma.publishNotification.updateMany({ where, data: { deliveredAt: new Date(), leaseOwner: null, error: null } });
    } catch {
      await prisma.publishNotification.updateMany({ where, data: { leaseOwner: null, error: "Notification delivery failed; retry scheduled.", nextTryAt: new Date(Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(job.attempts, 6))) } });
    }
  }
}
