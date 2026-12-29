-- AlterTable
ALTER TABLE "CustomCapability" ADD COLUMN     "requiresVerified" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "SigningKey" (
    "kid" TEXT NOT NULL,
    "publicJwk" JSONB NOT NULL,
    "privateKeyEnc" TEXT NOT NULL,
    "activeFrom" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,

    CONSTRAINT "SigningKey_pkey" PRIMARY KEY ("kid")
);

-- CreateTable
CREATE TABLE "TrustedIssuer" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "tenantClaimName" TEXT NOT NULL DEFAULT '',
    "tenantClaimValue" TEXT NOT NULL DEFAULT '',
    "staticJwks" JSONB,
    "defaultCapabilities" JSONB NOT NULL DEFAULT '[]',
    "workspaceId" TEXT,
    "maxAgents" INTEGER NOT NULL DEFAULT 100,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrustedIssuer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalIdentity" (
    "id" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "tenant" TEXT NOT NULL DEFAULT '',
    "subject" TEXT NOT NULL,
    "actorDid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsedAssertion" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UsedAssertion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TokenAudience" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'resource',
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "introspectSecretHash" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TokenAudience_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IssuedToken" (
    "jti" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "audience" TEXT NOT NULL,
    "assurance" TEXT NOT NULL,
    "certIds" JSONB NOT NULL DEFAULT '[]',
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IssuedToken_pkey" PRIMARY KEY ("jti")
);

-- CreateIndex
CREATE INDEX "SigningKey_activeFrom_idx" ON "SigningKey"("activeFrom");

-- CreateIndex
CREATE UNIQUE INDEX "TrustedIssuer_issuer_tenantClaimName_tenantClaimValue_key" ON "TrustedIssuer"("issuer", "tenantClaimName", "tenantClaimValue");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalIdentity_actorDid_key" ON "ExternalIdentity"("actorDid");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalIdentity_issuer_tenant_subject_key" ON "ExternalIdentity"("issuer", "tenant", "subject");

-- CreateIndex
CREATE INDEX "UsedAssertion_expiresAt_idx" ON "UsedAssertion"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "TokenAudience_url_key" ON "TokenAudience"("url");

-- CreateIndex
CREATE INDEX "IssuedToken_subject_issuedAt_idx" ON "IssuedToken"("subject", "issuedAt");

-- CreateIndex
CREATE INDEX "IssuedToken_expiresAt_idx" ON "IssuedToken"("expiresAt");

-- AddForeignKey
ALTER TABLE "TrustedIssuer" ADD CONSTRAINT "TrustedIssuer_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalIdentity" ADD CONSTRAINT "ExternalIdentity_actorDid_fkey" FOREIGN KEY ("actorDid") REFERENCES "Actor"("did") ON DELETE SET NULL ON UPDATE CASCADE;

