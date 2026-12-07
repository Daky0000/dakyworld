-- What people ask the Website Builder agent (services/agentRequestLog.ts).
-- Additive: one new table, nothing existing changes.
-- Rollback: DROP TABLE "AgentRequestLog";
-- CreateTable
CREATE TABLE "AgentRequestLog" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "siteId" TEXT NOT NULL,
    "userId" TEXT,
    "pageId" TEXT,
    "selectedFieldId" TEXT,
    "action" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "attachments" INTEGER NOT NULL DEFAULT 0,
    "route" TEXT NOT NULL,
    "actionKind" TEXT,
    "model" TEXT,
    "provider" TEXT,
    "level" TEXT,
    "costUsd" DOUBLE PRECISION,
    "credits" INTEGER,
    "durationMs" INTEGER NOT NULL,
    "proposedChanges" INTEGER NOT NULL DEFAULT 0,
    "affectedPages" INTEGER NOT NULL DEFAULT 0,
    "structuralActions" INTEGER NOT NULL DEFAULT 0,
    "findings" INTEGER NOT NULL DEFAULT 0,
    "candidate" TEXT,
    "explanation" TEXT,
    "error" TEXT,
    "outcome" TEXT,
    "outcomeAt" TIMESTAMP(3),
    "appliedChanges" INTEGER,

    CONSTRAINT "AgentRequestLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentRequestLog_createdAt_idx" ON "AgentRequestLog"("createdAt");

-- CreateIndex
CREATE INDEX "AgentRequestLog_siteId_createdAt_idx" ON "AgentRequestLog"("siteId", "createdAt");

-- CreateIndex
CREATE INDEX "AgentRequestLog_candidate_createdAt_idx" ON "AgentRequestLog"("candidate", "createdAt");

-- CreateIndex
CREATE INDEX "AgentRequestLog_userId_idx" ON "AgentRequestLog"("userId");

-- AddForeignKey
ALTER TABLE "AgentRequestLog" ADD CONSTRAINT "AgentRequestLog_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRequestLog" ADD CONSTRAINT "AgentRequestLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

