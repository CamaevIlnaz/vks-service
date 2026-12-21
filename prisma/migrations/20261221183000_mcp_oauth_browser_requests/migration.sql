-- Серверные браузерные сессии MCP и незавершённые OAuth-запросы.
-- Cookie хранит только случайный токен, параметры authorize остаются на сервере.

-- CreateTable
CREATE TABLE "mcp_browser_sessions" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_browser_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_authorization_requests" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" INTEGER,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "state" TEXT,
    "resource" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_authorization_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_browser_sessions_tokenHash_key" ON "mcp_browser_sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "mcp_browser_sessions_userId_revokedAt_expiresAt_idx" ON "mcp_browser_sessions"("userId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "mcp_browser_sessions_expiresAt_idx" ON "mcp_browser_sessions"("expiresAt");

-- CreateIndex
CREATE INDEX "mcp_authorization_requests_userId_idx" ON "mcp_authorization_requests"("userId");

-- CreateIndex
CREATE INDEX "mcp_authorization_requests_expiresAt_idx" ON "mcp_authorization_requests"("expiresAt");

-- AddForeignKey
ALTER TABLE "mcp_browser_sessions" ADD CONSTRAINT "mcp_browser_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_authorization_requests" ADD CONSTRAINT "mcp_authorization_requests_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_authorization_requests" ADD CONSTRAINT "mcp_authorization_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
