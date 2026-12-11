CREATE TABLE "SiteDraftCheckpoint" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "pageId" TEXT NOT NULL REFERENCES "SitePage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "name" TEXT NOT NULL,
  "automatic" BOOLEAN NOT NULL DEFAULT false,
  "revision" INTEGER NOT NULL,
  "sourceHash" TEXT NOT NULL,
  "values" JSONB NOT NULL,
  "actorName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SiteDraftCheckpoint_pageId_createdAt_idx" ON "SiteDraftCheckpoint"("pageId", "createdAt");
ALTER TABLE "SiteAsset" ADD COLUMN "folder" TEXT NOT NULL DEFAULT '';
CREATE TABLE "SiteEditorPresence" (
  "pageId" TEXT NOT NULL REFERENCES "SitePage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "fieldId" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("pageId", "userId", "sessionId")
);
CREATE INDEX "SiteEditorPresence_updatedAt_idx" ON "SiteEditorPresence"("updatedAt");
