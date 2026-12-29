import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth-config";
import { OAuthError } from "@/lib/oauth/errors";
import { answer, optionalText, readJsonObject } from "@/lib/oauth/http";
import { issueHumanToken } from "@/lib/oauth/issue";

export const dynamic = "force-dynamic";

/** An access token for the signed-in human (docs/WAG_TOKENS.md §6.3). */
export function POST(req: Request): Promise<Response> {
  return answer(async () => {
    const body = await readJsonObject(req);
    const session = await getServerSession(authOptions);
    if (!session?.user?.did)
      throw new OAuthError("invalid_client", "Not signed in");
    return issueHumanToken(session.user.did, {
      resource: optionalText(body.resource, "resource"),
      scope: optionalText(body.scope, "scope"),
    });
  });
}
