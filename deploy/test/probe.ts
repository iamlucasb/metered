import { createHash } from "node:crypto";

// Stack test support (deploy/test/stack-test.ts), never deployed: makes HTTP
// requests from inside a container of the stack, where the test itself
// cannot reach (the consuming app's network, the admin's network). Reads a
// JSON array of requests on standard input, sends them one after the other,
// and prints a JSON array of the answers: status, headers, body as text,
// its SHA-256, when its first and last bytes arrived, and the SHA-256 of the
// request's body as sent.

type ProbeRequest = {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** Stops reading the answer once its first bytes came, as an app that gives up. */
  readonly abortAfterFirstByte?: boolean;
};

type ProbeAnswer = {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly bodySha256: string;
  /** The request's body as sent, to compare with what its target received. */
  readonly requestSha256: string;
  readonly firstByteMs: number | null;
  readonly totalMs: number;
  /** The kind of error that ended the request or its body, if one did. */
  readonly error: string | null;
};

async function send(request: ProbeRequest): Promise<ProbeAnswer> {
  const started = performance.now();
  const chunks: Uint8Array[] = [];
  let status = 0;
  let headers: Record<string, string> = {};
  let firstByteMs: number | null = null;
  let error: string | null = null;
  try {
    const response = await fetch(request.url, {
      method: request.method ?? "GET",
      headers: request.headers ?? {},
      ...(request.body !== undefined && { body: request.body }),
      redirect: "manual",
    });
    status = response.status;
    headers = Object.fromEntries(response.headers.entries());
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        firstByteMs ??= performance.now() - started;
        chunks.push(value);
        if (request.abortAfterFirstByte) {
          await reader.cancel();
          error = "aborted by the probe";
          break;
        }
      }
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.name : "unknown";
  }
  const body = Buffer.concat(chunks);
  return {
    status,
    headers,
    body: body.toString("utf8"),
    bodySha256: createHash("sha256").update(body).digest("hex"),
    requestSha256: createHash("sha256")
      .update(request.body ?? "")
      .digest("hex"),
    firstByteMs,
    totalMs: performance.now() - started,
    error,
  };
}

const requests = JSON.parse(await Bun.stdin.text()) as ProbeRequest[];
const answers: ProbeAnswer[] = [];
for (const request of requests) answers.push(await send(request));
console.log(JSON.stringify(answers));
