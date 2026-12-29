import { deriveOrgSessionToken, sha256Hex } from "../app/session-sync/crypto";

/** Feed the deployed session-sync mutation only hashes, exactly as a verified sync push would. */
export const fixtureSessions = (run: (name: string, args: Record<string, unknown>) => Promise<unknown>) => {
  let seq = 0;
  const seed = async (accountId: string, deviceId: string, expiresAt = Date.now() + 3600000) => {
    const sessionId = crypto.randomUUID();
    const token = await deriveOrgSessionToken(sessionId, "fixture");
    const orgTokenHash = await sha256Hex(token);
    await run("sessionSync:_applyEvent", {
      seq: ++seq,
      sentAt: Date.now(),
      event: {
        kind: "upsert",
        session: { sessionId, accountId, deviceId, orgTokenHash, expiresAt },
      },
    });
    return token;
  };
  const bootstrap = async () => {
    await run("teams:bootstrapAdmin", { account: "account-7" });
    return seed("account-7", "admin");
  };
  return { seed, bootstrap };
};
