import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The session's CSRF token as a page shows it: XORed with a random mask,
 * new for each page, the mask in front (base64url). Compressed pages that
 * also echo what a request asked for must not hold the same secret twice
 * (BREACH): the token a page holds is never the one of the page before.
 */
export function maskCsrfToken(token: string): string {
  const held = Buffer.from(token, "utf8");
  const mask = randomBytes(held.length);
  return Buffer.concat([mask, xor(held, mask)]).toString("base64url");
}

/** Whether `presented` is the session's token under any mask. */
export function isMaskedCsrfToken(presented: unknown, token: string): boolean {
  if (typeof presented !== "string") return false;
  const held = Buffer.from(token, "utf8");
  const bytes = Buffer.from(presented, "base64url");
  if (
    bytes.length !== 2 * held.length ||
    bytes.toString("base64url") !== presented
  ) {
    return false;
  }
  const unmasked = xor(
    bytes.subarray(held.length),
    bytes.subarray(0, held.length),
  );
  return timingSafeEqual(unmasked, held);
}

function xor(data: Uint8Array, mask: Uint8Array): Buffer {
  return Buffer.from(data.map((byte, index) => byte ^ (mask[index] ?? 0)));
}
