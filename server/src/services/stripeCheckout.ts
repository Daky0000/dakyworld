import { prisma } from "../lib/prisma.js";
import { getStripe } from "../lib/stripe.js";
import { getSetting, SETTING } from "../lib/settings.js";
import { stripeMinorAmount } from "../lib/stripeMoney.js";
import { assertPaymentMode } from "../lib/paymentMode.js";
import { appUrl } from "./emailSender.js";
import { PaymentRefused } from "./payments.js";

/** One durable attempt and one provider idempotency key, including response-loss retries. */
export async function raiseStripePayment(invoiceId: string) {
  const stripe = await getStripe();
  if (!stripe) throw new PaymentRefused("Stripe is not configured.", 503);
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId }, include: { client: true } });
  if (!invoice) throw new PaymentRefused("Invoice not found.", 404);
  if (invoice.status === "PAID") throw new PaymentRefused("This invoice has already been paid.", 409);
  const amount = Number(invoice.amountTotal);
  const unitAmount = stripeMinorAmount(amount, invoice.currency);
  const paymentMode = (await getSetting(SETTING.STRIPE_SECRET_KEY))?.startsWith("sk_test_") ? "test" : "live";
  const base = await appUrl();
  const data = { invoiceId, provider: "stripe", reference: `stripe-${invoiceId}`, amount, currency: invoice.currency, email: invoice.client.email, paymentMode };
  let attempt = await prisma.paymentAttempt.findUnique({ where: { invoiceId } });
  if (!attempt) {
    if (invoice.paymentRef) throw new PaymentRefused("Reconcile the existing checkout before creating a Stripe payment.", 409);
    try { attempt = await prisma.paymentAttempt.create({ data }); }
    catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      attempt = await prisma.paymentAttempt.findUnique({ where: { invoiceId } });
    }
  }
  if (!attempt || attempt.provider !== "stripe" || Number(attempt.amount) !== amount || attempt.currency !== invoice.currency || attempt.email !== invoice.client.email) {
    throw new PaymentRefused("Reconcile the existing checkout before changing billing details.", 409);
  }
  assertPaymentMode(attempt.paymentMode, paymentMode);
  if (attempt.url) return { url: attempt.url };
  // Stripe retains idempotency keys for at least 24 hours. Never blindly retry
  // an uncertain creation after that provider guarantee could have expired.
  if (Date.now() - attempt.createdAt.getTime() > 20 * 3_600_000) throw new PaymentRefused("This Stripe checkout needs reconciliation before another request.", 409);
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [{ price_data: { currency: invoice.currency.toLowerCase(), product_data: { name: `Invoice ${invoice.invoiceNumber}` }, unit_amount: unitAmount }, quantity: 1 }],
    customer_email: attempt.email ?? undefined,
    success_url: `${base}/invoices/${invoice.id}?paid=1`, cancel_url: `${base}/invoices/${invoice.id}`,
    metadata: { invoiceId: invoice.id },
  }, { idempotencyKey: `invoice-${attempt.id}` });
  if (!session.url || Boolean(session.livemode) !== (paymentMode === "live")) throw new PaymentRefused("Stripe returned an invalid checkout. Reconcile this attempt.", 502);
  await prisma.$transaction([
    prisma.paymentAttempt.update({ where: { id: attempt.id }, data: { reference: session.id, url: session.url, state: "PENDING" } }),
    prisma.invoice.update({ where: { id: invoice.id }, data: { paymentProvider: "stripe", paymentMode, paymentRef: session.id, stripePaymentIntentId: session.id, paymentUrl: session.url } }),
  ]);
  return { url: session.url };
}
