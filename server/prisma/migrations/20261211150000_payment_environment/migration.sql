ALTER TABLE "Invoice" ADD COLUMN "paymentMode" TEXT NOT NULL DEFAULT 'live';
ALTER TABLE "WebsitePurchase" ADD COLUMN "paymentMode" TEXT NOT NULL DEFAULT 'live';
ALTER TABLE "PaymentAttempt" ADD COLUMN "paymentMode" TEXT NOT NULL DEFAULT 'live';
ALTER TABLE "PaymentReceipt" ADD COLUMN "paymentMode" TEXT NOT NULL DEFAULT 'live';
ALTER TABLE "PaystackEvent" ADD COLUMN "paymentMode" TEXT NOT NULL DEFAULT 'live';
ALTER TABLE "PaystackEvent" ADD COLUMN "leaseOwner" TEXT;
ALTER TABLE "PaymentWebhookEvent" ADD COLUMN "paymentMode" TEXT NOT NULL DEFAULT 'live';
CREATE TABLE "PaymentActivation" (
  "invoiceId" TEXT PRIMARY KEY,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "leaseOwner" TEXT,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PaymentActivation_completedAt_nextTryAt_idx" ON "PaymentActivation"("completedAt", "nextTryAt");

-- Preserve the selected historical environment before the operator changes it.
-- The production audit independently verified all six current subscriptions as test.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "AppSetting" WHERE "key" = 'paystack.mode' AND "value" = 'test' AND "secret" = false) THEN
    UPDATE "PaymentAttempt" SET "paymentMode" = 'test' WHERE "provider" = 'paystack';
    UPDATE "Invoice" SET "paymentMode" = 'test' WHERE "paymentProvider" = 'paystack';
    UPDATE "WebsitePurchase" p SET "paymentMode" = 'test' FROM "Invoice" i WHERE p."invoiceId" = i.id AND i."paymentMode" = 'test';
    UPDATE "PaymentReceipt" r SET "paymentMode" = 'test' FROM "WebsitePurchase" p WHERE r."purchaseId" = p.id AND p."paymentMode" = 'test';
    UPDATE "PaystackEvent" SET "paymentMode" = 'test';
  END IF;
END $$;

-- Remove previously counted test money without deleting its invoice or receipt history.
UPDATE "Client" c SET "lifetimeValue" = GREATEST(0, c."lifetimeValue" - totals.amount)
FROM (
  SELECT "clientId", SUM(amount) AS amount FROM (
    SELECT "clientId", "amountTotal" AS amount FROM "Invoice" WHERE "paymentMode" = 'test' AND status = 'PAID'
    UNION ALL
    SELECT p."clientId", r.amount FROM "PaymentReceipt" r JOIN "WebsitePurchase" p ON p.id = r."purchaseId" WHERE r."paymentMode" = 'test'
  ) payments GROUP BY "clientId"
) totals WHERE c.id = totals."clientId";

INSERT INTO "PaymentActivation" ("invoiceId")
SELECT id FROM "Invoice" WHERE status = 'PAID' AND "paymentMode" = 'live'
AND ("carePlanId" IS NOT NULL OR EXISTS (SELECT 1 FROM "WebsitePurchase" p WHERE p."invoiceId" = "Invoice".id AND p."billingState" = 'NONE'));
