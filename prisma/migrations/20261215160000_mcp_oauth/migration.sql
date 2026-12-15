-- OAuth 2.1 для удалённых MCP-клиентов, подтверждение разрушительных действий
-- и короткие ссылки на поток записи. Секреты токенов в базе не хранятся.

-- CreateEnum
CREATE TYPE "McpActionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'USED');

-- CreateTable
CREATE TABLE "mcp_oauth_clients" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "redirectUris" TEXT[],
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_oauth_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_authorization_codes" (
    "id" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" INTEGER NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_authorization_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_oauth_grants" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" INTEGER NOT NULL,
    "scopes" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "refreshHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "replacedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_oauth_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_access_tokens" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "grantId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" INTEGER NOT NULL,
    "scopes" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_access_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_pending_actions" (
    "id" UUID NOT NULL,
    "userId" INTEGER NOT NULL,
    "clientId" UUID NOT NULL,
    "tool" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "status" "McpActionStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_pending_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_media_links" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "recordingId" UUID NOT NULL,
    "disposition" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_media_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_authorization_codes_codeHash_key" ON "mcp_authorization_codes"("codeHash");

-- CreateIndex
CREATE INDEX "mcp_authorization_codes_userId_idx" ON "mcp_authorization_codes"("userId");

-- CreateIndex
CREATE INDEX "mcp_authorization_codes_expiresAt_idx" ON "mcp_authorization_codes"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_oauth_grants_refreshHash_key" ON "mcp_oauth_grants"("refreshHash");

-- CreateIndex
CREATE INDEX "mcp_oauth_grants_userId_clientId_revokedAt_idx" ON "mcp_oauth_grants"("userId", "clientId", "revokedAt");

-- CreateIndex
CREATE INDEX "mcp_oauth_grants_expiresAt_idx" ON "mcp_oauth_grants"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_access_tokens_tokenHash_key" ON "mcp_access_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "mcp_access_tokens_userId_clientId_revokedAt_idx" ON "mcp_access_tokens"("userId", "clientId", "revokedAt");

-- CreateIndex
CREATE INDEX "mcp_access_tokens_expiresAt_idx" ON "mcp_access_tokens"("expiresAt");

-- CreateIndex
CREATE INDEX "mcp_pending_actions_userId_status_expiresAt_idx" ON "mcp_pending_actions"("userId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "mcp_pending_actions_clientId_tool_payloadHash_status_idx" ON "mcp_pending_actions"("clientId", "tool", "payloadHash", "status");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_media_links_tokenHash_key" ON "mcp_media_links"("tokenHash");

-- CreateIndex
CREATE INDEX "mcp_media_links_expiresAt_idx" ON "mcp_media_links"("expiresAt");

-- AddForeignKey
ALTER TABLE "mcp_authorization_codes" ADD CONSTRAINT "mcp_authorization_codes_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_authorization_codes" ADD CONSTRAINT "mcp_authorization_codes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_oauth_grants" ADD CONSTRAINT "mcp_oauth_grants_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_oauth_grants" ADD CONSTRAINT "mcp_oauth_grants_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_access_tokens" ADD CONSTRAINT "mcp_access_tokens_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "mcp_oauth_grants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_access_tokens" ADD CONSTRAINT "mcp_access_tokens_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_access_tokens" ADD CONSTRAINT "mcp_access_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_pending_actions" ADD CONSTRAINT "mcp_pending_actions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_pending_actions" ADD CONSTRAINT "mcp_pending_actions_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_media_links" ADD CONSTRAINT "mcp_media_links_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
