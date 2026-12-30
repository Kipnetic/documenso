-- CreateTable
CREATE TABLE "AiConnection" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clientIdHash" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeHash" TEXT,
    "codeChallenge" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "tokenHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "userId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,

    CONSTRAINT "AiConnection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AiConnection_codeHash_key" ON "AiConnection"("codeHash");

-- CreateIndex
CREATE UNIQUE INDEX "AiConnection_tokenHash_key" ON "AiConnection"("tokenHash");

-- CreateIndex
CREATE INDEX "AiConnection_userId_idx" ON "AiConnection"("userId");

-- CreateIndex
CREATE INDEX "AiConnection_teamId_idx" ON "AiConnection"("teamId");

-- AddForeignKey
ALTER TABLE "AiConnection" ADD CONSTRAINT "AiConnection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiConnection" ADD CONSTRAINT "AiConnection_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

