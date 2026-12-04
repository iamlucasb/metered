import { refSearchSchema } from "@iamlucasb/metered-protocol";
import { type GatewayClient, GatewayUnavailableError } from "../gateway-client";
import { formatCredits } from "./format";
import { SCREENS, type SidebarClient } from "./layout";

/** A result of the command palette: where Enter goes. */
export type PaletteItem = {
  readonly kind: "screen" | "client" | "app-key" | "copy";
  readonly label: string;
  /** Right of the label: a shortcut, a balance, a key number, an app. */
  readonly hint: string;
  readonly href: string;
};

/** The fewest characters of a ref the palette searches copies with. */
const MIN_REF_SEARCH = 4;
const MAX_KEYS = 8;
const MAX_COPIES = 8;

/** Lowercase, without accents: `Sécurité` matches `securite`. */
function folded(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/**
 * The palette's results for what the operator typed: the screens and the
 * clients, then the gateway's app keys and copies (refs and app names only,
 * never content). Without the gateway, the screens and the clients still.
 */
export async function paletteItems(
  query: string,
  sources: {
    readonly clients: readonly SidebarClient[];
    readonly gateway: Pick<GatewayClient, "appKeys" | "copyUsage">;
  },
): Promise<PaletteItem[]> {
  const q = folded(query.trim());
  const matches = (text: string) => q === "" || folded(text).includes(q);
  const items: PaletteItem[] = [
    ...SCREENS.filter((screen) => matches(screen.label)).map(
      (screen): PaletteItem => ({
        kind: "screen",
        label: screen.label,
        hint: `g ${screen.go}`,
        href: screen.href,
      }),
    ),
    ...sources.clients
      .filter((client) => matches(client.name))
      .map(
        (client): PaletteItem => ({
          kind: "client",
          label: client.name,
          hint: `${formatCredits(client.balanceHundredths)} crédits`,
          href: `/clients/${client.id}`,
        }),
      ),
  ];
  if (q === "") return items;
  const ref = query.trim();
  const searchCopies =
    ref.length >= MIN_REF_SEARCH && refSearchSchema.safeParse(ref).success;
  try {
    const [keys, copies] = await Promise.all([
      sources.gateway.appKeys(),
      searchCopies
        ? sources.gateway.copyUsage({ ref })
        : Promise.resolve({ copies: [] }),
    ]);
    items.push(
      ...keys
        .filter((key) => key.revokedAt === null && matches(key.app))
        .slice(0, MAX_KEYS)
        .map(
          (key): PaletteItem => ({
            kind: "app-key",
            label: key.app,
            hint: `clé n° ${key.id}`,
            href: `/keys#key-${key.id}`,
          }),
        ),
      ...copies.copies.slice(0, MAX_COPIES).map(
        (copy): PaletteItem => ({
          kind: "copy",
          label: copy.copyRef,
          hint: copy.app,
          href: `/usage?ref=${encodeURIComponent(copy.copyRef)}#copies`,
        }),
      ),
    );
  } catch (error) {
    if (!(error instanceof GatewayUnavailableError)) throw error;
  }
  return items;
}
