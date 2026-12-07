-- Provider provenance for the Python-first / Apify-fallback router.
-- Additive and nullable: existing runs keep NULL, which means Apify.
-- Rollback: ALTER TABLE "ScraperRun" DROP COLUMN "provider", DROP COLUMN "fallbackReason", DROP COLUMN "providerDetail";
ALTER TABLE "ScraperRun" ADD COLUMN "provider" TEXT;
ALTER TABLE "ScraperRun" ADD COLUMN "fallbackReason" TEXT;
ALTER TABLE "ScraperRun" ADD COLUMN "providerDetail" JSONB;
