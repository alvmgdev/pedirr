-- Requests made while Hub did not answer, kept until they can be sent.
CREATE TABLE "WaitingRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "parts" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "error" TEXT,
    "attemptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaitingRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WaitingRequest_userId_kind_identifier_key" ON "WaitingRequest"("userId", "kind", "identifier");
CREATE INDEX "WaitingRequest_error_attemptedAt_idx" ON "WaitingRequest"("error", "attemptedAt");
ALTER TABLE "WaitingRequest" ADD CONSTRAINT "WaitingRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
