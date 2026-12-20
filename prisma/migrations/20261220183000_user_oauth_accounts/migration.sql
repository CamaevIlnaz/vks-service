-- Связь пользователя с аккаунтом внешнего OAuth-провайдера.
-- Уникальность (provider, providerUserId) не даёт привязать один Яндекс ID к двум пользователям.

-- CreateTable
CREATE TABLE "user_oauth_accounts" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_oauth_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_oauth_accounts_provider_providerUserId_key" ON "user_oauth_accounts"("provider", "providerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "user_oauth_accounts_userId_provider_key" ON "user_oauth_accounts"("userId", "provider");

-- CreateIndex
CREATE INDEX "user_oauth_accounts_userId_idx" ON "user_oauth_accounts"("userId");

-- AddForeignKey
ALTER TABLE "user_oauth_accounts" ADD CONSTRAINT "user_oauth_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
