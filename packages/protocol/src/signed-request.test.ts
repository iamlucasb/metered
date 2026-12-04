import { describe, expect, it } from "vitest";
import {
  createMemorySignatureNonces,
  createSignedRequestVerifier,
  generateRequestSigningKeys,
  type RequestSigner,
  readRequestSigner,
} from "./signed-request.ts";

const AT = Date.UTC(2030, 0, 15, 12, 0, 0);

const keys = generateRequestSigningKeys();
const signer: RequestSigner = readRequestSigner(keys.privateKey);

function signed(
  init: { method?: string; url?: string; body?: string } = {},
  at = AT,
): Request {
  const method = init.method ?? "POST";
  const url = init.url ?? "http://gateway.example:8081/v1/app-keys?x=1";
  const body = new TextEncoder().encode(init.body ?? '{"app":"sample-app"}');
  const headers = signer.sign({ method, url, body }, at);
  return new Request(url, {
    method,
    headers,
    ...(method === "GET" ? {} : { body }),
  });
}

function verifier(at = AT) {
  return createSignedRequestVerifier(keys.publicKey, { now: () => at });
}

describe("signed requests", () => {
  it("accepts a request signed with the matching private key", async () => {
    const result = await verifier().verify(signed());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.body)).toBe(
        '{"app":"sample-app"}',
      );
    }
  });

  it("accepts a signed GET without a body", async () => {
    const request = signed({ method: "GET", url: "http://g/v1/x", body: "" });
    expect((await verifier().verify(request)).ok).toBe(true);
  });

  it("refuses a request without a signature", async () => {
    const request = new Request("http://g/v1/app-keys");
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "missing signature",
    });
  });

  it("refuses a request signed with another key", async () => {
    const other = readRequestSigner(generateRequestSigningKeys().privateKey);
    const body = new Uint8Array();
    const url = "http://g/v1/app-keys";
    const request = new Request(url, {
      headers: other.sign({ method: "GET", url, body }, AT),
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "bad signature",
    });
  });

  it("refuses a body changed after signing", async () => {
    const original = signed();
    const request = new Request(original.url, {
      method: "POST",
      headers: original.headers,
      body: '{"app":"other-app"}',
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "content digest mismatch",
    });
  });

  it("refuses a body and digest both changed after signing", async () => {
    const original = signed();
    const body = new TextEncoder().encode('{"app":"other-app"}');
    const digest = new Bun.CryptoHasher("sha256").update(body).digest("base64");
    const headers = new Headers(original.headers);
    headers.set("content-digest", `sha-256=:${digest}:`);
    const request = new Request(original.url, {
      method: "POST",
      headers,
      body,
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "bad signature",
    });
  });

  it("refuses a signature moved to another path or query", async () => {
    const original = signed({ url: "http://g/v1/app-keys/1/revoke" });
    for (const url of [
      "http://g/v1/app-keys/2/revoke",
      `${original.url}?x=2`,
    ]) {
      const request = new Request(url, {
        method: "POST",
        headers: original.headers,
        body: '{"app":"sample-app"}',
      });
      expect(await verifier().verify(request)).toEqual({
        ok: false,
        reason: "bad signature",
      });
    }
  });

  it("refuses a signature moved to another method", async () => {
    const original = signed({ method: "GET", url: "http://g/v1/x", body: "" });
    const request = new Request(original.url, {
      method: "DELETE",
      headers: original.headers,
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "bad signature",
    });
  });

  it("refuses a replayed request", async () => {
    const check = verifier();
    const request = signed();
    const replay = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: '{"app":"sample-app"}',
    });
    expect((await check.verify(request)).ok).toBe(true);
    expect(await check.verify(replay)).toEqual({
      ok: false,
      reason: "replayed nonce",
    });
  });

  it("refuses an expired signature", async () => {
    const request = signed({}, AT);
    expect(await verifier(AT + 61_000).verify(request)).toEqual({
      ok: false,
      reason: "signature expired",
    });
  });

  it("refuses a signature created in the future", async () => {
    const request = signed({}, AT + 10_000);
    expect(await verifier(AT).verify(request)).toEqual({
      ok: false,
      reason: "signature not yet valid",
    });
  });

  it("refuses a signature whose parameters are not the expected ones", async () => {
    const original = signed();
    const headers = new Headers(original.headers);
    headers.set(
      "signature-input",
      (headers.get("signature-input") ?? "").replace(
        '"@method" "@authority" "@path" "@query" "content-digest"',
        '"@method" "@path" "@query" "content-digest"',
      ),
    );
    const request = new Request(original.url, {
      method: "POST",
      headers,
      body: '{"app":"sample-app"}',
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "unexpected signature parameters",
    });
  });

  it("checks the signature before reading the body", async () => {
    const other = readRequestSigner(generateRequestSigningKeys().privateKey);
    const url = "http://g/v1/app-keys";
    const headers = other.sign(
      { method: "POST", url, body: new Uint8Array() },
      AT,
    );
    const endless = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
    });
    const request = new Request(url, {
      method: "POST",
      headers,
      body: endless,
      duplex: "half",
    } as RequestInit);
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "bad signature",
    });
  });

  it("refuses a body over the cap once the signature holds", async () => {
    const body = "x".repeat(1024 * 1024 + 1);
    expect(await verifier().verify(signed({ body }))).toEqual({
      ok: false,
      reason: "body too large",
    });
    const small = createSignedRequestVerifier(keys.publicKey, {
      now: () => AT,
      maxBodyBytes: 16,
    });
    expect(await small.verify(signed({ body: "x".repeat(17) }))).toEqual({
      ok: false,
      reason: "body too large",
    });
  });

  it("refuses a signature made before the verifier started, so a restart allows no replay", async () => {
    const request = signed({}, AT);
    expect(await verifier(AT + 10_000).verify(request)).toEqual({
      ok: false,
      reason: "signature older than the verifier",
    });
  });

  it("refuses a signature moved to another host", async () => {
    const original = signed({ url: "http://gateway.example:8081/v1/x" });
    const request = new Request("http://other.example:8081/v1/x", {
      method: "POST",
      headers: original.headers,
      body: '{"app":"sample-app"}',
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "bad signature",
    });
  });

  it("refuses a signature tagged for another API", async () => {
    const original = signed();
    const headers = new Headers(original.headers);
    headers.set(
      "signature-input",
      (headers.get("signature-input") ?? "").replace(
        'tag="metered-internal"',
        'tag="metered-consumption"',
      ),
    );
    const request = new Request(original.url, {
      method: "POST",
      headers,
      body: '{"app":"sample-app"}',
    });
    expect(await verifier().verify(request)).toEqual({
      ok: false,
      reason: "signature tagged for another API",
    });
  });

  it("accepts either of the admin's two keys during a rotation", async () => {
    const next = generateRequestSigningKeys();
    const check = createSignedRequestVerifier(
      [keys.publicKey, next.publicKey],
      {
        now: () => AT,
      },
    );
    const url = "http://g/v1/x";
    const body = new Uint8Array();
    for (const privateKey of [keys.privateKey, next.privateKey]) {
      const request = new Request(url, {
        headers: readRequestSigner(privateKey).sign(
          { method: "GET", url, body },
          AT,
        ),
      });
      expect((await check.verify(request)).ok).toBe(true);
    }
  });

  it("refuses a replay after a restart in the same second, when the nonces outlive the verifier", async () => {
    const nonces = createMemorySignatureNonces();
    const request = signed();
    const replay = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: '{"app":"sample-app"}',
    });
    const before = createSignedRequestVerifier(keys.publicKey, {
      now: () => AT,
      nonces,
    });
    expect((await before.verify(request)).ok).toBe(true);
    const restarted = createSignedRequestVerifier(keys.publicKey, {
      now: () => AT,
      nonces,
    });
    expect(await restarted.verify(replay)).toEqual({
      ok: false,
      reason: "replayed nonce",
    });
  });

  it("signs with RFC 9421 headers and a RFC 9530 content digest", () => {
    const headers = new Headers(
      signer.sign(
        { method: "GET", url: "http://g/v1/x", body: new Uint8Array() },
        AT,
      ),
    );
    expect(headers.get("content-digest")).toBe(
      "sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:",
    );
    expect(headers.get("signature-input")).toMatch(
      /^sig1=\("@method" "@authority" "@path" "@query" "content-digest"\);created=1894708800;expires=1894708860;nonce="[A-Za-z0-9_-]{22}";keyid="admin";alg="ed25519";tag="metered-internal"$/,
    );
    expect(headers.get("signature")).toMatch(/^sig1=:[A-Za-z0-9+/]{86}==:$/);
  });

  it("refuses a key that is not an Ed25519 key", () => {
    expect(() => readRequestSigner("bm90LWEta2V5")).toThrow(
      "not an Ed25519 private key",
    );
    expect(() => createSignedRequestVerifier("bm90LWEta2V5")).toThrow(
      "not an Ed25519 public key",
    );
  });
});

describe("signed requests from consuming apps", () => {
  const appKeys = generateRequestSigningKeys();
  const appSigner = readRequestSigner(appKeys.privateKey, "sample-app");
  const url = "http://gateway.example:8080/v1/balance";

  function appRequest(at = AT): Request {
    return new Request(url, {
      headers: appSigner.sign(
        { method: "GET", url, body: new Uint8Array() },
        at,
      ),
    });
  }

  it("names the app as the key id, and the verifier checks it against that app's keys", async () => {
    const asked: string[] = [];
    const check = createSignedRequestVerifier(
      (keyId) => {
        asked.push(keyId);
        return keyId === "sample-app" ? [appKeys.publicKey] : [];
      },
      { now: () => AT },
    );
    const result = await check.verify(appRequest());
    expect(result).toMatchObject({ ok: true, keyId: "sample-app" });
    expect(asked).toEqual(["sample-app"]);
  });

  it("accepts the new or the old key during a rotation", async () => {
    const check = createSignedRequestVerifier(
      () => [generateRequestSigningKeys().publicKey, appKeys.publicKey],
      { now: () => AT },
    );
    expect((await check.verify(appRequest())).ok).toBe(true);
  });

  it("refuses a key id with no key", async () => {
    const check = createSignedRequestVerifier(() => [], { now: () => AT });
    expect(await check.verify(appRequest())).toEqual({
      ok: false,
      reason: "unknown key",
    });
  });

  it("refuses an app's signature where only the admin's key is accepted", async () => {
    const check = createSignedRequestVerifier(appKeys.publicKey, {
      now: () => AT,
    });
    expect(await check.verify(appRequest())).toEqual({
      ok: false,
      reason: "signature tagged for another API",
    });
  });

  it("tags an app's signature for the consumption API", () => {
    const headers = new Headers(
      appSigner.sign({ method: "GET", url, body: new Uint8Array() }, AT),
    );
    expect(headers.get("signature-input")).toMatch(
      /keyid="sample-app";alg="ed25519";tag="metered-consumption"$/,
    );
  });

  it("never looks up the admin's key id among the apps' keys", async () => {
    const adminSigner = readRequestSigner(appKeys.privateKey);
    const asked: string[] = [];
    const check = createSignedRequestVerifier(
      (keyId) => {
        asked.push(keyId);
        return [appKeys.publicKey];
      },
      { now: () => AT },
    );
    const request = new Request(url, {
      headers: adminSigner.sign(
        { method: "GET", url, body: new Uint8Array() },
        AT,
      ),
    });
    expect(await check.verify(request)).toEqual({
      ok: false,
      reason: "signature tagged for another API",
    });
    expect(asked).toEqual([]);
  });

  it("refuses an admin's signature tagged for the consumption API", async () => {
    const check = createSignedRequestVerifier(appKeys.publicKey, {
      now: () => AT,
    });
    const headers = new Headers(appRequest().headers);
    headers.set(
      "signature-input",
      (headers.get("signature-input") ?? "").replace(
        'keyid="sample-app"',
        'keyid="admin"',
      ),
    );
    expect(await check.verify(new Request(url, { headers }))).toEqual({
      ok: false,
      reason: "signature tagged for another API",
    });
  });

  it("refuses a key id that is not an app name", () => {
    expect(() => readRequestSigner(appKeys.privateKey, "Not An App")).toThrow(
      "key id",
    );
  });
});
