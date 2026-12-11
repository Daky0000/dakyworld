import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { productionPaymentFilter } from "../lib/paymentMode.js";

/** Recover post-payment work after crashes without re-settling or re-charging an invoice. */
export async function processPaymentActivations(now = new Date()) {
  const jobs = await prisma.paymentActivation.findMany({ where: { completedAt: null, nextTryAt: { lte: now } }, orderBy: { createdAt: "asc" }, take: 25 });
  for (const job of jobs) {
    const leaseOwner = randomUUID();
    const claim = await prisma.paymentActivation.updateMany({ where: { invoiceId: job.invoiceId, completedAt: null, nextTryAt: { lte: now } }, data: { leaseOwner, nextTryAt: new Date(Date.now() + 120_000), attempts: { increment: 1 } } });
    if (!claim.count) continue;
    const where = { invoiceId: job.invoiceId, leaseOwner, completedAt: null };
    try {
      const invoice = await prisma.invoice.findFirst({ where: { id: job.invoiceId, status: "PAID", ...productionPaymentFilter() } });
      if (invoice) {
        const purchase = await prisma.websitePurchase.findUnique({ where: { invoiceId: invoice.id }, select: { id: true, billingState: true, providerSubscriptionCode: true, status: true } });
        if (purchase && !purchase.providerSubscriptionCode && purchase.status !== "CANCELLED") {
          // UNCERTAIN must be reconciled by the provider inbox, never by another POST.
          if (purchase.billingState !== "NONE") throw new Error("Subscription reconciliation is required.");
          const { updatePurchaseStatus } = await import("./websiteCommerce.js");
          await updatePurchaseStatus(purchase.id, "ACTIVE");
        }
        if (invoice.carePlanId) {
          const { activatePaidRetainer } = await import("./retainerCheckout.js");
          await activatePaidRetainer(invoice.id, invoice.paidAt ?? now);
        }
      }
      await prisma.paymentActivation.updateMany({ where, data: { completedAt: new Date(), leaseOwner: null, error: null } });
    } catch {
      await prisma.paymentActivation.updateMany({ where, data: { leaseOwner: null, error: "Paid invoice activation needs reconciliation; retry scheduled.", nextTryAt: new Date(Date.now() + Math.min(3_600_000, 30_000 * 2 ** Math.min(job.attempts, 7))) } });
    }
  }
}
