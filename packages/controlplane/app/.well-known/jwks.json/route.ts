import { publicDocument } from "@/lib/oauth/http";
import { getPublicKeys, JWKS_MAX_AGE_SECONDS } from "@/lib/oauth/signing-keys";

export const dynamic = "force-dynamic";

export const GET = () => publicDocument(JWKS_MAX_AGE_SECONDS, getPublicKeys);
