-- A guarantor statement can now arrive as typed text, not only as a photograph.
--
-- Riders whose guarantor sent the statement as a message had nothing physical
-- to point a camera at, so the one document they could not produce was the one
-- blocking their approval.

ALTER TABLE "rider_documents" ALTER COLUMN "fileUrl" DROP NOT NULL;
ALTER TABLE "rider_documents" ADD COLUMN "textBody" TEXT;

-- Neither-present is the one state that must never exist. Without this, a bug
-- upstream writes a row that ops reads as a submitted document whose only
-- control is a View link pointing at nothing -- the failure is invisible until
-- a reviewer clicks it.
ALTER TABLE "rider_documents"
  ADD CONSTRAINT "rider_documents_body_present"
  CHECK ("fileUrl" IS NOT NULL OR "textBody" IS NOT NULL);
