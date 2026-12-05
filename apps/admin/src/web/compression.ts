import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import type { MiddlewareHandler } from "hono";

/**
 * Compression of the admin's answers: over a slow link to the operator,
 * every kilobyte counts, and pages and assets are text that shrinks five to
 * ten times. Brotli when the browser accepts it, gzip otherwise.
 */
export type Encoding = "br" | "gzip";

/** Below this, compressing saves less than the bytes it costs to say so. */
const MIN_BYTES = 1024;

/** The encoding to answer with, from the request's `Accept-Encoding`. */
export function encodingFor(
  acceptEncoding: string | undefined,
): Encoding | null {
  const accepted = new Set(
    (acceptEncoding ?? "")
      .split(",")
      .map((part) => {
        const [name = "", ...params] = part.trim().toLowerCase().split(";");
        const q = params
          .map((param) => param.trim())
          .find((param) => param.startsWith("q="));
        return q === undefined || Number(q.slice(2)) > 0 ? name.trim() : "";
      })
      .filter((name) => name !== ""),
  );
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return null;
}

/**
 * `bytes` compressed: `fast` for a page made for one request, `best` for an
 * asset compressed once when the admin starts.
 */
export function compress(
  bytes: Uint8Array,
  encoding: Encoding,
  effort: "fast" | "best",
): Uint8Array {
  if (encoding === "gzip") {
    return gzipSync(bytes, { level: effort === "best" ? 9 : 6 });
  }
  return brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]:
        effort === "best" ? constants.BROTLI_MAX_QUALITY : 5,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  });
}

/** Whether an answer of this size is worth compressing. */
export const worthCompressing = (size: number) => size >= MIN_BYTES;

/** The content types made per request: pages and the palette's JSON. */
const DYNAMIC_TYPES = /^(text\/html|application\/json)\b/;

/**
 * Compresses the pages and JSON answers the browser accepts compressed;
 * leaves alone what is already encoded, empty or tiny.
 */
export const compressAnswers: MiddlewareHandler = async (c, next) => {
  await next();
  const encoding = encodingFor(c.req.header("accept-encoding"));
  const response = c.res;
  if (
    encoding === null ||
    c.req.method === "HEAD" ||
    response.body === null ||
    response.headers.has("content-encoding") ||
    !DYNAMIC_TYPES.test(response.headers.get("content-type") ?? "")
  ) {
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const worth = worthCompressing(bytes.length);
  // Hono merges the former answer's headers into the new one.
  c.res = new Response(
    worth ? compress(bytes, encoding, "fast") : bytes,
    response,
  );
  c.res.headers.append("vary", "accept-encoding");
  c.res.headers.delete("content-length");
  if (worth) c.res.headers.set("content-encoding", encoding);
};
