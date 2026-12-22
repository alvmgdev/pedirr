-- Text search of the local catalog: by words in any order, ignoring accents, and by similarity.
-- pg_trgm ships with PostgreSQL and is trusted, so the database's owner may install it. It goes
-- in "public" by name because Pedirr's tables may live in another schema.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE TABLE "HubTeam" (
    "id" TEXT NOT NULL,
    "shortId" TEXT,
    "name" TEXT NOT NULL,
    "leagueName" TEXT,
    "sportName" TEXT,
    "country" TEXT,
    "logoUrl" TEXT,
    "searchText" TEXT NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HubTeam_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "HubTeam_syncedAt_idx" ON "HubTeam"("syncedAt");
CREATE INDEX "HubTeam_searchText_idx" ON "HubTeam" USING GIN ("searchText" public.gin_trgm_ops);

ALTER TABLE "HubLeague" ADD COLUMN "searchText" TEXT NOT NULL DEFAULT '';
ALTER TABLE "HubEvent" ADD COLUMN "searchText" TEXT NOT NULL DEFAULT '';
-- Enough to find what is already copied; the next copy also removes accents and punctuation.
UPDATE "HubLeague" SET "searchText" = lower("name");
UPDATE "HubEvent" SET "searchText" =
    lower(concat_ws(' ', "name", "homeTeamName", "awayTeamName", "item"->>'leagueName'));
CREATE INDEX "HubEvent_searchText_idx" ON "HubEvent" USING GIN ("searchText" public.gin_trgm_ops);
CREATE INDEX "HubEvent_homeTeamId_idx" ON "HubEvent"("homeTeamId");
CREATE INDEX "HubEvent_awayTeamId_idx" ON "HubEvent"("awayTeamId");
