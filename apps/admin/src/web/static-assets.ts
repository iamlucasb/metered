import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { compress, type Encoding, encodingFor } from "./compression";

/**
 * The admin's stylesheet and script, served under a name that holds a hash
 * of their content (`/static/admin.<hash>.css`): a browser keeps them a
 * year without asking again, and a new version comes under a new name.
 * Compressed once, when the admin starts.
 */
type Asset = {
  readonly type: string;
  readonly bodies: Readonly<Record<Encoding | "identity", Uint8Array>>;
};

/** A year: the longest a browser is asked to keep a file. */
const IMMUTABLE = "public, max-age=31536000, immutable";

function load(file: string, type: string): { path: string; asset: Asset } {
  const body = new Uint8Array(
    readFileSync(new URL(`./static/${file}`, import.meta.url)),
  );
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
  const [name, extension] = file.split(".");
  return {
    path: `/static/${name}.${hash}.${extension}`,
    asset: {
      type,
      bodies: {
        identity: body,
        br: compress(body, "br", "best"),
        gzip: compress(body, "gzip", "best"),
      },
    },
  };
}

const css = load("admin.css", "text/css; charset=utf-8");
const js = load("admin.js", "text/javascript; charset=utf-8");

/** The paths the pages link. */
export const ASSET_PATHS = { css: css.path, js: js.path } as const;

const ASSETS = new Map<string, Asset>([
  [css.path, css.asset],
  [js.path, js.asset],
]);

/** The asset at `path` in the encoding the browser accepts, or null. */
export function staticAsset(
  path: string,
  acceptEncoding: string | undefined,
): Response | null {
  const asset = ASSETS.get(path);
  if (asset === undefined) return null;
  const encoding = encodingFor(acceptEncoding);
  const headers: Record<string, string> = {
    "content-type": asset.type,
    "cache-control": IMMUTABLE,
    vary: "accept-encoding",
  };
  if (encoding !== null) headers["content-encoding"] = encoding;
  return new Response(asset.bodies[encoding ?? "identity"], { headers });
}
