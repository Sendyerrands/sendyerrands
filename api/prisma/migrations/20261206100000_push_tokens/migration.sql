-- Push delivery for notifications that are already being written.
--
-- `notifications` becomes the outbox: `pushedAt` marks a row as handed to
-- Expo. Backfilled to now() for every existing row, because those updates are
-- historical — shipping push must not fire months of old order transitions at
-- everyone the first time the worker runs.

ALTER TABLE "notifications" ADD COLUMN "pushedAt" TIMESTAMP(3);
UPDATE "notifications" SET "pushedAt" = now() WHERE "pushedAt" IS NULL;

CREATE INDEX "notifications_pushedAt_createdAt_idx"
  ON "notifications" ("pushedAt", "createdAt");

CREATE TABLE "push_tokens" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'android',
    "userId" TEXT,
    "riderId" TEXT,
    "disabledAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "push_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "push_tokens_token_key" ON "push_tokens" ("token");
CREATE INDEX "push_tokens_userId_disabledAt_idx" ON "push_tokens" ("userId", "disabledAt");
CREATE INDEX "push_tokens_riderId_disabledAt_idx" ON "push_tokens" ("riderId", "disabledAt");

-- One owner, never both, never neither. A token belonging to nobody would be
-- fanned out to by no query and never cleaned up.
ALTER TABLE "push_tokens"
  ADD CONSTRAINT "push_tokens_one_owner"
  CHECK (("userId" IS NOT NULL) <> ("riderId" IS NOT NULL));

ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_riderId_fkey"
  FOREIGN KEY ("riderId") REFERENCES "riders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
