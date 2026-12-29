import { publicDocument } from "@/lib/oauth/http";
import { authorizationServerMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";

export const GET = () => publicDocument(300, authorizationServerMetadata);
