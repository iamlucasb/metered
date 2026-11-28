import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServiceAccount } from "./config";
import { createVertexTokenSource } from "./vertex-token";

let server: ReturnType<typeof Bun.serve>;
let issued: number;
let status: number;
let account: ServiceAccount;

beforeEach(() => {
  issued = 0;
  status = 200;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      await request.text();
      await Bun.sleep(20);
      if (status !== 200) return new Response("denied", { status });
      issued += 1;
      return Response.json({
        access_token: `token-${issued}`,
        expires_in: 3600,
      });
    },
  });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  account = {
    type: "service_account",
    project_id: "sample-project",
    client_email: "gateway@sample-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: `http://127.0.0.1:${server.port}/token`,
  };
});

afterEach(() => {
  server.stop(true);
});

describe("createVertexTokenSource", () => {
  it("shares one token request between concurrent callers", async () => {
    const source = createVertexTokenSource(account);
    const tokens = await Promise.all([source.token(), source.token()]);
    expect(tokens).toEqual(["token-1", "token-1"]);
    expect(issued).toBe(1);
  });

  it("keeps a token until five minutes before it expires", async () => {
    let now = 1_000_000;
    const source = createVertexTokenSource(account, () => now);
    expect(await source.token()).toBe("token-1");
    now += 54 * 60 * 1000;
    expect(await source.token()).toBe("token-1");
    now += 2 * 60 * 1000;
    expect(await source.token()).toBe("token-2");
  });

  it("fails without echoing the token endpoint's answer, then retries", async () => {
    status = 403;
    const source = createVertexTokenSource(account);
    await expect(source.token()).rejects.toThrow("token endpoint answered 403");
    status = 200;
    expect(await source.token()).toBe("token-1");
  });
});
