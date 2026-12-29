-- CreateTable
CREATE TABLE "WorkloadIdentity" (
    "id" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "staticJwks" JSONB,
    "actorDid" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "WorkloadIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkloadIdentity_actorDid_idx" ON "WorkloadIdentity"("actorDid");

-- CreateIndex
CREATE UNIQUE INDEX "WorkloadIdentity_issuer_subject_key" ON "WorkloadIdentity"("issuer", "subject");

-- AddForeignKey
ALTER TABLE "WorkloadIdentity" ADD CONSTRAINT "WorkloadIdentity_actorDid_fkey" FOREIGN KEY ("actorDid") REFERENCES "Actor"("did") ON DELETE CASCADE ON UPDATE CASCADE;

