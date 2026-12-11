CREATE TABLE "PublishNotification" (
  id TEXT PRIMARY KEY,
  "eventId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "pageId" TEXT NOT NULL,
  subject TEXT NOT NULL,
  paragraph TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deliveredAt" TIMESTAMP(3),
  "leaseOwner" TEXT,
  error TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PublishNotification_deliveredAt_nextTryAt_idx" ON "PublishNotification"("deliveredAt", "nextTryAt");
CREATE INDEX "PublishNotification_eventId_idx" ON "PublishNotification"("eventId");
