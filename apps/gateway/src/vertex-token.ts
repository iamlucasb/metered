import { createSign } from "node:crypto";
import { z } from "zod";
import type { ServiceAccount } from "./config";

const CLOUD_PLATFORM = "https://www.googleapis.com/auth/cloud-platform";
const LIFETIME_SECONDS = 3600;
/** A token is renewed this long before it expires. */
const RENEW_MARGIN_MS = 5 * 60 * 1000;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/** An OAuth access token for Vertex AI, from a service account. */
export type VertexTokenSource = { token(): Promise<string> };

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/** The signed JWT a service account trades for an access token (RFC 7523). */
function assertionOf(account: ServiceAccount, nowMs: number): string {
  const issuedAt = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: CLOUD_PLATFORM,
      aud: account.token_uri,
      iat: issuedAt,
      exp: issuedAt + LIFETIME_SECONDS,
    }),
  );
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${claims}`)
    .sign(account.private_key);
  return `${header}.${claims}.${base64url(signature)}`;
}

/**
 * Tokens from the service account's token endpoint, kept until five minutes
 * before they expire; concurrent callers share one request. A failure is
 * thrown without the endpoint's answer, which is not logged.
 */
export function createVertexTokenSource(
  account: ServiceAccount,
  now: () => number = Date.now,
): VertexTokenSource {
  let cached: { token: string; renewAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const started = now();
    const response = await fetch(account.token_uri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: assertionOf(account, started),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`token endpoint answered ${response.status}`);
    }
    const parsed = tokenResponseSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error("token endpoint answer not usable");
    cached = {
      token: parsed.data.access_token,
      renewAt: started + parsed.data.expires_in * 1000 - RENEW_MARGIN_MS,
    };
    return parsed.data.access_token;
  }

  return {
    token() {
      if (cached !== null && now() < cached.renewAt) {
        return Promise.resolve(cached.token);
      }
      pending ??= fetchToken().finally(() => {
        pending = null;
      });
      return pending;
    },
  };
}
