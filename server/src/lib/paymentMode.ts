/** Test payments retain their audit history but never fund production access or revenue. */
export function productionPaymentFilter(): { paymentMode?: string } {
  const deployed = process.env.NODE_ENV === "production" || process.env.RAILWAY_PROJECT_ID
    || process.env.RAILWAY_SERVICE_ID || process.env.RENDER || process.env.VERCEL
    || process.env.FLY_APP_NAME || process.env.DYNO || process.env.KUBERNETES_SERVICE_HOST;
  return deployed ? { paymentMode: "live" } : {};
}

export class PaymentEnvironmentError extends Error {}

export function assertPaymentMode(recordMode: string | null | undefined, activeMode: string | null) {
  if (recordMode && recordMode !== activeMode) throw new PaymentEnvironmentError("This payment belongs to a different payment environment. Start a new checkout.");
}

export function countsAsRevenue(mode: string | undefined): boolean {
  return !productionPaymentFilter().paymentMode || mode === "live";
}
