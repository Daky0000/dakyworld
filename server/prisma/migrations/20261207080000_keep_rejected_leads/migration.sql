-- Keep rejected leads instead of deleting them; they are stored in the "Rejected leads" list.
ALTER TABLE "LeadThesis" ALTER COLUMN "deleteRejected" SET DEFAULT false;
UPDATE "LeadThesis" SET "deleteRejected" = false WHERE "deleteRejected" = true;
