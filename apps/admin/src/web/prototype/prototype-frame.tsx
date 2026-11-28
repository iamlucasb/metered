/** @jsxImportSource hono/jsx */
import type {
  AppKeyListing,
  CopyUsageList,
  MonthUsage,
  NewAppKey,
  PriceList,
  UsageMonth,
} from "@metered/protocol";
import type { Child } from "hono/jsx";
import type { AuditEntry, ChainCheck } from "../../audit-log";
import type { PasskeyListing } from "../../auth";
import { formatCount, monthLabel } from "../format";
import type {
  ClientSummary,
  LedgerMovement,
  ProtoClient,
  ProtoCopy,
} from "./prototype-data";

// PROTOTYPE, throwaway (branch prototype/admin-styles, never merged): what
// every variant of the admin receives, the floating variant switcher, and
// small formatting helpers. Each variant owns its whole layout.

export const VARIANT_KEYS = ["A", "B", "C", "D", "E", "F"] as const;
export type VariantKey = (typeof VARIANT_KEYS)[number];
export const VARIANT_NAMES: Record<VariantKey, string> = {
  A: "Sobre",
  B: "Console",
  C: "Finance",
  D: "Cartes",
  E: "Console claire",
  F: "Console épurée",
};

export type Frame = {
  readonly variant: VariantKey;
  readonly variantName: string;
  /** Path and query of the current page, for the switcher. */
  readonly url: URL;
  readonly recent: boolean;
  /** A stub state's message: "nothing was sent", and so on. */
  readonly stubNotice: string | null;
};

export type OverviewProps = Frame & {
  readonly month: string;
  readonly months: readonly UsageMonth[];
  readonly usage: MonthUsage;
  readonly priceList: PriceList;
  readonly clients: readonly ClientSummary[];
};

export type ClientsProps = Frame & {
  readonly month: string;
  readonly months: readonly string[];
  readonly clients: readonly ClientSummary[];
};

export type StatementLine = {
  readonly copy: ProtoCopy;
  readonly creditsHundredths: number;
  readonly amountCents: number;
};

export type ClientProps = Frame & {
  readonly month: string;
  readonly months: readonly string[];
  readonly summary: ClientSummary;
  readonly ledger: readonly LedgerMovement[];
  /** The month's statement, newest copies first, all of them. */
  readonly statement: readonly StatementLine[];
  readonly keys: readonly AppKeyListing[];
};

export type UsageProps = Frame & {
  readonly month: string;
  readonly months: readonly UsageMonth[];
  readonly usage: MonthUsage;
  readonly copies: CopyUsageList;
  readonly ref: string | null;
  readonly refError: boolean;
  readonly clients: readonly ProtoClient[];
};

export type KeysProps = Frame & {
  readonly keys: readonly AppKeyListing[];
  /** The "shown once" state. */
  readonly created: NewAppKey | null;
  /** The revoke confirmation stub. */
  readonly revoking: AppKeyListing | null;
  readonly clients: readonly ProtoClient[];
};

export type PricesProps = Frame & { readonly priceList: PriceList };

export type AuditProps = Frame & {
  readonly entries: readonly AuditEntry[];
  readonly chain: ChainCheck;
  readonly head: { readonly seq: number; readonly hash: string } | null;
};

export type SecurityProps = Frame & {
  readonly passkeys: readonly PasskeyListing[];
  readonly recoveryCodesLeft: number;
};

export type SignInProps = Frame & { readonly recoveryOpen: boolean };

export type Variant = {
  readonly key: VariantKey;
  readonly name: string;
  readonly overview: (props: OverviewProps) => Child;
  readonly clients: (props: ClientsProps) => Child;
  readonly client: (props: ClientProps) => Child;
  readonly usage: (props: UsageProps) => Child;
  readonly keys: (props: KeysProps) => Child;
  readonly prices: (props: PricesProps) => Child;
  readonly audit: (props: AuditProps) => Child;
  readonly security: (props: SecurityProps) => Child;
  readonly signIn: (props: SignInProps) => Child;
};

/** A link inside the prototype: keeps the variant. */
export function href(
  frame: Pick<Frame, "variant">,
  path: string,
  params: Record<string, string | undefined> = {},
): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) search.set(name, value);
  }
  search.set("variant", frame.variant);
  const [pathname, hash] = path.split("#");
  return `${pathname}?${search.toString()}${hash === undefined ? "" : `#${hash}`}`;
}

/** The `<head>` of a variant: its own stylesheet, the switcher's assets. */
export function ProtoHead(props: {
  title: string;
  stylesheet: string;
  /** A blocking script run before the page paints (variant F's theme). */
  headScript?: string | undefined;
}) {
  return (
    <head>
      <meta charset="utf-8" />
      {props.headScript !== undefined && (
        <script src={`/static/proto/${props.headScript}`} />
      )}
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="referrer" content="same-origin" />
      <title>{`${props.title} · metered (prototype)`}</title>
      <link rel="stylesheet" href={`/static/proto/${props.stylesheet}`} />
      <link rel="stylesheet" href="/static/proto/prototype.css" />
      <script src="/static/proto/prototype.js" defer />
    </head>
  );
}

/**
 * The floating bar: previous variant, current one, next one. Arrow keys do
 * the same (prototype.js). Rendered only when the prototype is on, which is
 * never in production.
 */
export function Switcher(props: { frame: Frame }) {
  const index = VARIANT_KEYS.indexOf(props.frame.variant);
  const at = (offset: number) => {
    const i = (index + offset + VARIANT_KEYS.length) % VARIANT_KEYS.length;
    const url = new URL(props.frame.url);
    url.searchParams.set("variant", VARIANT_KEYS[i] ?? "A");
    return {
      href: `${url.pathname}${url.search}`,
      label: `${VARIANT_KEYS[i]} · ${VARIANT_NAMES[VARIANT_KEYS[i] ?? "A"]}`,
    };
  };
  const previous = at(-1);
  const next = at(1);
  return (
    <nav class="proto-switcher" aria-label="Variantes du prototype">
      <a
        href={previous.href}
        data-proto="previous"
        title={`Variante précédente : ${previous.label} (←)`}
      >
        ←
      </a>
      <span class="proto-switcher-label">
        <span class="proto-switcher-tag">prototype</span>
        {props.frame.variant} · {props.frame.variantName}
      </span>
      <a
        href={next.href}
        data-proto="next"
        title={`Variante suivante : ${next.label} (→)`}
      >
        →
      </a>
    </nav>
  );
}

const NARROW_SPACE = "\u202f";
const MINUS = "\u2212";

/** Cents as euros: `1 234,56 €`. */
export function euros(cents: number, decimals = 2): string {
  const sign = cents < 0 ? MINUS : "";
  const abs = Math.abs(Math.round(cents));
  if (decimals === 0)
    return `${sign}${formatCount(Math.round(abs / 100))}${NARROW_SPACE}€`;
  return `${sign}${formatCount(Math.floor(abs / 100))},${String(abs % 100).padStart(2, "0")}${NARROW_SPACE}€`;
}

/** Hundredths of credits: `1 234,56`, or whole credits. */
export function credits(hundredths: number, decimals = 2): string {
  const sign = hundredths < 0 ? MINUS : "";
  const abs = Math.abs(Math.round(hundredths));
  if (decimals === 0) return `${sign}${formatCount(Math.round(abs / 100))}`;
  return `${sign}${formatCount(Math.floor(abs / 100))},${String(abs % 100).padStart(2, "0")}`;
}

export function signedCredits(hundredths: number, decimals = 2): string {
  return hundredths > 0
    ? `+${credits(hundredths, decimals)}`
    : credits(hundredths, decimals);
}

/** A ratio as a French percentage: `72 %`. */
export function percent(part: number, whole: number, decimals = 0): string {
  if (whole === 0) return "0 %";
  const value = (part / whole) * 100;
  return `${value.toFixed(decimals).replace(".", ",")}${NARROW_SPACE}%`;
}

const MONTHS_SHORT = [
  "janv.",
  "févr.",
  "mars",
  "avr.",
  "mai",
  "juin",
  "juil.",
  "août",
  "sept.",
  "oct.",
  "nov.",
  "déc.",
];

export function monthShort(month: string): string {
  return MONTHS_SHORT[Number(month.slice(5, 7)) - 1] ?? month;
}

export { monthLabel };

/** `2030-06-18` as `18 juin 2030`. */
export function dayLabel(day: string): string {
  const [, month = "", rest = ""] = /^(\d{4}-\d{2})-(\d{2})/.exec(day) ?? [];
  return `${Number(rest)} ${monthLabel(month)}`;
}

/** `2030-06-18` as `18/06`. */
export function dayShort(day: string): string {
  return `${day.slice(8, 10)}/${day.slice(5, 7)}`;
}

/** Days between a day and the prototype's today. */
export function daysSince(day: string, now: number): number {
  return Math.floor((now - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
}

export const AUDIT_LABELS: Record<string, string> = {
  "setup.token_issued": "Jeton de mise en service émis",
  "setup.completed": "Mise en service",
  "sign_in.succeeded": "Connexion",
  "sign_in.failed": "Connexion refusée",
  "reauth.succeeded": "Vérification par passkey",
  "passkey.added": "Passkey ajoutée",
  "app_key.created": "Clé d'app créée",
  "app_key.revoked": "Clé d'app révoquée",
  "usage.exported": "Export mensuel",
  "client.created": "Client créé",
  "ledger.adjusted": "Ajustement de crédits",
  "invoice.reminded": "Relance envoyée",
  "invoice.issued": "Facture émise",
};

export const ACTOR_LABELS: Record<string, string> = {
  operator: "opérateur",
  console: "console du serveur",
  anonymous: "inconnu",
};

export const INVOICE_STATUS_LABELS = {
  paid: "payée",
  unpaid: "à payer",
  overdue: "en retard",
} as const;

export const LEDGER_KIND_LABELS = {
  purchase: "Achat",
  consumption: "Consommation",
  adjustment: "Ajustement",
} as const;

/** Points of a line through values, in a box. */
export function linePoints(
  values: readonly number[],
  width: number,
  height: number,
  max = Math.max(...values, 1),
  min = Math.min(0, ...values),
): string {
  const step = values.length > 1 ? width / (values.length - 1) : width;
  return values
    .map((value, i) => {
      const y = height - ((value - min) / (max - min || 1)) * height;
      return `${(i * step).toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/** The month before and after, inside the prototype's months. */
export function monthNeighbours(
  month: string,
  months: readonly string[],
): { previous: string | null; next: string | null } {
  const sorted = [...months].sort();
  const i = sorted.indexOf(month);
  return {
    previous: i > 0 ? (sorted[i - 1] ?? null) : null,
    next: i >= 0 && i < sorted.length - 1 ? (sorted[i + 1] ?? null) : null,
  };
}

/** A whole page of a variant: its head, its body, the switcher. */
export function ProtoDocument(props: {
  frame: Frame;
  title: string;
  stylesheet: string;
  bodyClass?: string;
  headScript?: string;
  children?: Child;
}) {
  return (
    <html lang="fr">
      <ProtoHead
        title={props.title}
        stylesheet={props.stylesheet}
        headScript={props.headScript}
      />
      <body class={props.bodyClass}>
        {props.children}
        <Switcher frame={props.frame} />
      </body>
    </html>
  );
}
