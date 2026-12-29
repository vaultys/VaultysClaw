import {
  answer,
  optionalText,
  readBytes,
  readJsonObject,
} from "@/lib/oauth/http";
import { SESSION_SECONDS, startSession } from "@/lib/oauth/srp-sessions";

export const dynamic = "force-dynamic";

/** Our half of the VaultysID exchange (docs/WAG_TOKENS.md §5.1, step 1). */
export function POST(req: Request): Promise<Response> {
  return answer(async () => {
    const opening = readBytes(
      optionalText((await readJsonObject(req)).challenge, "challenge"),
      "challenge"
    );
    const { session, challenge } = await startSession(opening);
    return {
      session,
      challenge: Buffer.from(challenge).toString("base64url"),
      expires_in: SESSION_SECONDS,
    };
  });
}
