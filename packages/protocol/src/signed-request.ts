import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

// Requests between services signed with Ed25519, as a strict subset of HTTP
// Message Signatures (RFC 9421) with a content digest (RFC 9530): one
// signature, `sig1`, over the method, the path, the query and the digest of
// the body, valid 60 seconds, with a nonce that the verifier refuses twice.
// The signer holds the private key; the verifier only the public key. The
// key id names the signer: `admin` for the admin, the app's name for a
// consuming app. The verifier checks the signature on the headers before it
// reads the body, reads at most a cap, and refuses signatures made before it
// started: its nonces live in memory, and a restart must not make a request
// replayable.

/** The key id of the admin's signing key. */
export const ADMIN_KEY_ID = "admin";

/** A key id: `admin`, or an app name (a lowercase slug). */
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

const VALIDITY_SECONDS = 60;
/** The largest body a verifier reads by default: signed bodies are small. */
const MAX_BODY_BYTES = 1024 * 1024;
/** How far ahead of the verifier's clock a signature may be created. */
const CLOCK_SKEW_SECONDS = 5;
const COMPONENTS = '("@method" "@path" "@query" "content-digest")';
const SIGNATURE_INPUT =
  /^sig1=\("@method" "@path" "@query" "content-digest"\);created=(\d{1,12});expires=(\d{1,12});nonce="([A-Za-z0-9_-]{22,64})";keyid="([a-z0-9][a-z0-9-]{0,62})";alg="ed25519"$/;
const SIGNATURE = /^sig1=:([A-Za-z0-9+/]{86}==):$/;

/** What a request signature covers. */
export type SignedRequestParts = {
  readonly method: string;
  readonly url: string;
  readonly body: Uint8Array;
};

export type RequestSigner = {
  /** The headers to add to the request: `content-digest`, `signature-input`, `signature`. */
  sign(parts: SignedRequestParts, nowMs?: number): Record<string, string>;
};

export type SignedRequestCheck =
  | { readonly ok: true; readonly body: Uint8Array; readonly keyId: string }
  | { readonly ok: false; readonly reason: string };

export type SignedRequestVerifier = {
  /** Checks the signature of a request and returns its body, read once. */
  verify(request: Request): Promise<SignedRequestCheck>;
};

/** A new key pair, each key as base64url DER (PKCS #8 private, SPKI public). */
export function generateRequestSigningKeys(): {
  readonly privateKey: string;
  readonly publicKey: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
    publicKey: publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
  };
}

function contentDigest(body: Uint8Array): string {
  return `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
}

function signatureBase(
  method: string,
  url: URL,
  digest: string,
  params: string,
): Buffer {
  return Buffer.from(
    [
      `"@method": ${method.toUpperCase()}`,
      `"@path": ${url.pathname}`,
      `"@query": ${url.search === "" ? "?" : url.search}`,
      `"content-digest": ${digest}`,
      `"@signature-params": ${params}`,
    ].join("\n"),
  );
}

function signatureParams(
  created: number,
  nonce: string,
  keyId: string,
): string {
  return `${COMPONENTS};created=${created};expires=${created + VALIDITY_SECONDS};nonce="${nonce}";keyid="${keyId}";alg="ed25519"`;
}

function ed25519Key(
  encoded: string,
  read: (der: Buffer) => KeyObject,
  kind: string,
): KeyObject {
  try {
    const key = read(Buffer.from(encoded, "base64url"));
    if (key.asymmetricKeyType === "ed25519") return key;
  } catch {
    // Reported below, without the value.
  }
  throw new Error(`not an Ed25519 ${kind} key`);
}

/**
 * A signer from a base64url PKCS #8 Ed25519 private key, signing as
 * `keyId`: the admin by default, or a consuming app by its name.
 */
export function readRequestSigner(
  privateKey: string,
  keyId: string = ADMIN_KEY_ID,
): RequestSigner {
  if (!KEY_ID.test(keyId)) throw new Error("not a valid key id");
  const key = ed25519Key(
    privateKey,
    (der) => createPrivateKey({ key: der, format: "der", type: "pkcs8" }),
    "private",
  );
  return {
    sign(parts, nowMs = Date.now()) {
      const digest = contentDigest(parts.body);
      const params = signatureParams(
        Math.floor(nowMs / 1000),
        randomBytes(16).toString("base64url"),
        keyId,
      );
      const base = signatureBase(
        parts.method,
        new URL(parts.url),
        digest,
        params,
      );
      return {
        "content-digest": digest,
        "signature-input": `sig1=${params}`,
        signature: `sig1=:${sign(null, base, key).toString("base64")}:`,
      };
    },
  };
}

/** The body, read as it comes, or null once it passes `maxBytes`. */
async function readCappedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

function publicKeyOf(encoded: string): KeyObject {
  return ed25519Key(
    encoded,
    (der) => createPublicKey({ key: der, format: "der", type: "spki" }),
    "public",
  );
}

/**
 * A verifier of signed requests. `publicKeys`: the admin's base64url SPKI
 * Ed25519 public key, accepted under the key id `admin` only; or a lookup
 * of the public keys of a key id (an app's active keys, several during a
 * rotation). It remembers the nonces of the signatures it accepted until
 * they expire, so a request cannot be replayed, and refuses signatures made
 * before it was created, so a restart does not reopen that window. It reads
 * at most `maxBodyBytes` of a body.
 */
export function createSignedRequestVerifier(
  publicKeys: string | ((keyId: string) => readonly string[]),
  nowMs: () => number = Date.now,
  maxBodyBytes: number = MAX_BODY_BYTES,
): SignedRequestVerifier {
  const adminKey =
    typeof publicKeys === "string" ? publicKeyOf(publicKeys) : null;
  const keysOf = (keyId: string): KeyObject[] => {
    if (typeof publicKeys === "string") {
      return keyId === ADMIN_KEY_ID && adminKey !== null ? [adminKey] : [];
    }
    const keys: KeyObject[] = [];
    for (const encoded of publicKeys(keyId)) {
      try {
        keys.push(publicKeyOf(encoded));
      } catch {
        // A stored key that does not read is no key.
      }
    }
    return keys;
  };
  /** Accepted nonces and when their signature expires, in seconds. */
  const seenNonces = new Map<string, number>();
  const startedAt = Math.floor(nowMs() / 1000);

  return {
    async verify(request) {
      const input = request.headers.get("signature-input");
      const signature = request.headers.get("signature");
      const digest = request.headers.get("content-digest");
      if (input === null || signature === null || digest === null) {
        return { ok: false, reason: "missing signature" };
      }
      const params = SIGNATURE_INPUT.exec(input);
      const signatureBytes = SIGNATURE.exec(signature)?.[1];
      if (params === null || signatureBytes === undefined) {
        return { ok: false, reason: "unexpected signature parameters" };
      }
      const created = Number(params[1]);
      const expires = Number(params[2]);
      const nonce = params[3] ?? "";
      const keyId = params[4] ?? "";
      if (expires - created !== VALIDITY_SECONDS) {
        return { ok: false, reason: "unexpected signature parameters" };
      }
      const now = Math.floor(nowMs() / 1000);
      if (created > now + CLOCK_SKEW_SECONDS) {
        return { ok: false, reason: "signature not yet valid" };
      }
      if (expires < now) return { ok: false, reason: "signature expired" };
      if (created < startedAt) {
        return { ok: false, reason: "signature older than the verifier" };
      }
      const keys = keysOf(keyId);
      if (keys.length === 0) return { ok: false, reason: "unknown key" };

      // The signature covers the digest header, not the body: it is checked
      // first, and only a signed request has its body read.
      const base = signatureBase(
        request.method,
        new URL(request.url),
        digest,
        input.slice("sig1=".length),
      );
      const signed = Buffer.from(signatureBytes, "base64");
      if (!keys.some((key) => verify(null, base, key, signed))) {
        return { ok: false, reason: "bad signature" };
      }
      const body = await readCappedBody(request, maxBodyBytes);
      if (body === null) return { ok: false, reason: "body too large" };
      if (digest !== contentDigest(body)) {
        return { ok: false, reason: "content digest mismatch" };
      }
      for (const [seen, until] of seenNonces) {
        if (until < now) seenNonces.delete(seen);
      }
      if (seenNonces.has(nonce)) return { ok: false, reason: "replayed nonce" };
      seenNonces.set(nonce, expires);
      return { ok: true, body, keyId };
    },
  };
}
