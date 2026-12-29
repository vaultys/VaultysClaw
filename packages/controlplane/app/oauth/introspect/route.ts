import { OAuthError } from "@/lib/oauth/errors";
import { answer, readForm } from "@/lib/oauth/http";
import { authenticateService, introspect } from "@/lib/oauth/introspect";

export const dynamic = "force-dynamic";

/** Token introspection (RFC 7662), for registered services only. */
export function POST(req: Request): Promise<Response> {
  return answer(async () => {
    const service = await authenticateService(req.headers.get("authorization"));
    const token = (await readForm(req)).get("token");
    if (!token) throw new OAuthError("invalid_request", "token is required");
    return introspect(service, token);
  });
}
