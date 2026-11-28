import { readFileSync } from "node:fs";
import {
  type AppKeyListing,
  type AppModelUsage,
  type CopyUsage,
  type MonthUsage,
  type PriceList,
  priceListSchema,
  type UsageMonth,
} from "@metered/protocol";
import type { AuditActor, AuditDetails, AuditLog } from "../../audit-log";
import type { PasskeyListing } from "../../auth";
import type { GatewayClient } from "../../gateway-client";
import { monthLabel } from "../format";
import { credits, dayLabel } from "./prototype-frame";

// PROTOTYPE, throwaway (branch prototype/admin-styles, never merged): the
// fictitious world every admin variant shows. Made-up clients, apps, refs,
// prices and amounts only. Deterministic, in memory, read-only.

/** The prototype's clock: a fixed day, so every screenshot shows the same data. */
export const PROTOTYPE_NOW = Date.parse("2030-06-18T09:42:00Z");
export const PROTOTYPE_MONTHS = [
  "2030-01",
  "2030-02",
  "2030-03",
  "2030-04",
  "2030-05",
  "2030-06",
] as const;
export const CURRENT_MONTH = "2030-06";

/** A fictitious conversion, per mille: 1 USD = 0,92 EUR in this prototype. */
const EUR_PER_MILLE_USD = 920;

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hexRef(random: () => number): string {
  let ref = "";
  for (let i = 0; i < 32; i += 1) ref += Math.floor(random() * 16).toString(16);
  return ref;
}

type ProtoApp = {
  readonly app: string;
  readonly client: string | null;
  /** Billed to the client; preprod apps are not. */
  readonly billed: boolean;
  /** Copies per month, January to June (June: up to the 18th). */
  readonly copies: readonly number[];
};

export const PROTO_APPS: readonly ProtoApp[] = [
  {
    app: "atelier-nord-prod",
    client: "atelier-nord",
    billed: true,
    copies: [1420, 1510, 1640, 1580, 1790, 1020],
  },
  {
    app: "atelier-nord-preprod",
    client: "atelier-nord",
    billed: false,
    copies: [40, 25, 60, 30, 45, 20],
  },
  {
    app: "cabinet-rive-prod",
    client: "cabinet-rive",
    billed: true,
    copies: [610, 700, 820, 860, 910, 540],
  },
  {
    app: "cabinet-rive-preprod",
    client: "cabinet-rive",
    billed: false,
    copies: [10, 30, 15, 22, 8, 12],
  },
  {
    app: "studio-lumen-prod",
    client: "studio-lumen",
    billed: true,
    copies: [180, 260, 300, 350, 420, 260],
  },
  {
    app: "demo-interne",
    client: null,
    billed: false,
    copies: [0, 0, 0, 12, 30, 8],
  },
];

export type InvoiceStatus = "paid" | "unpaid" | "overdue";

export type ProtoInvoice = {
  readonly number: string;
  readonly issuedOn: string;
  readonly dueOn: string;
  readonly creditsHundredths: number;
  readonly amountCents: number;
  readonly status: InvoiceStatus;
  readonly paidOn: string | null;
  /** Reminder dates, oldest first. */
  readonly reminders: readonly string[];
};

export type LedgerKind = "purchase" | "consumption" | "adjustment";

export type LedgerMovement = {
  readonly on: string;
  readonly kind: LedgerKind;
  readonly label: string;
  readonly creditsHundredths: number;
  readonly balanceHundredths: number;
};

export type ProtoClient = {
  readonly slug: string;
  readonly name: string;
  readonly contact: string;
  readonly since: string;
  /** Credits charged: the billed cost times this. */
  readonly multiple: number;
  readonly creditPriceCents: number;
  readonly apps: readonly ProtoApp[];
};

const CLIENT_BASE = [
  {
    slug: "atelier-nord",
    name: "Atelier Nord",
    contact: "facturation@atelier-nord.example",
    since: "2030-01-02",
    multiple: 4,
    creditPriceCents: 20,
  },
  {
    slug: "cabinet-rive",
    name: "Cabinet Rive",
    contact: "compta@cabinet-rive.example",
    since: "2030-01-02",
    multiple: 3,
    creditPriceCents: 25,
  },
  {
    slug: "studio-lumen",
    name: "Studio Lumen",
    contact: "admin@studio-lumen.example",
    since: "2030-01-02",
    multiple: 5,
    creditPriceCents: 30,
  },
] as const;

export const PROTO_CLIENTS: readonly ProtoClient[] = CLIENT_BASE.map(
  (client) => ({
    ...client,
    apps: PROTO_APPS.filter((app) => app.client === client.slug),
  }),
);

type InvoiceSeed = {
  readonly client: string;
  readonly number: string;
  readonly issuedOn: string;
  readonly credits: number;
  readonly paidOn: string | null;
  readonly reminders: readonly string[];
};

const INVOICE_SEEDS: readonly InvoiceSeed[] = [
  {
    client: "atelier-nord",
    number: "F-2030-001",
    issuedOn: "2030-01-02",
    credits: 3000,
    paidOn: "2030-01-12",
    reminders: [],
  },
  {
    client: "cabinet-rive",
    number: "F-2030-002",
    issuedOn: "2030-01-02",
    credits: 1000,
    paidOn: "2030-01-24",
    reminders: [],
  },
  {
    client: "studio-lumen",
    number: "F-2030-003",
    issuedOn: "2030-01-02",
    credits: 500,
    paidOn: "2030-02-03",
    reminders: [],
  },
  {
    client: "atelier-nord",
    number: "F-2030-004",
    issuedOn: "2030-03-02",
    credits: 3000,
    paidOn: "2030-03-09",
    reminders: [],
  },
  {
    client: "cabinet-rive",
    number: "F-2030-005",
    issuedOn: "2030-03-14",
    credits: 1000,
    paidOn: "2030-04-02",
    reminders: ["2030-03-30"],
  },
  {
    client: "studio-lumen",
    number: "F-2030-006",
    issuedOn: "2030-04-18",
    credits: 500,
    paidOn: null,
    reminders: ["2030-05-20", "2030-06-10"],
  },
  {
    client: "atelier-nord",
    number: "F-2030-007",
    issuedOn: "2030-05-06",
    credits: 5500,
    paidOn: "2030-05-15",
    reminders: [],
  },
  {
    client: "cabinet-rive",
    number: "F-2030-008",
    issuedOn: "2030-06-02",
    credits: 1000,
    paidOn: null,
    reminders: [],
  },
];

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

export function invoicesOf(slug: string): ProtoInvoice[] {
  const client = clientBySlug(slug);
  return INVOICE_SEEDS.filter((seed) => seed.client === slug)
    .map((seed) => {
      const dueOn = addDays(seed.issuedOn, 30);
      const overdue =
        seed.paidOn === null &&
        Date.parse(`${dueOn}T23:59:59Z`) < PROTOTYPE_NOW;
      return {
        number: seed.number,
        issuedOn: seed.issuedOn,
        dueOn,
        creditsHundredths: seed.credits * 100,
        amountCents: seed.credits * (client?.creditPriceCents ?? 0),
        status: (seed.paidOn !== null
          ? "paid"
          : overdue
            ? "overdue"
            : "unpaid") as InvoiceStatus,
        paidOn: seed.paidOn,
        reminders: seed.reminders,
      };
    })
    .reverse();
}

export function clientBySlug(slug: string): ProtoClient | undefined {
  return PROTO_CLIENTS.find((client) => client.slug === slug);
}

// Usage per app and month, from the copies and fixed shapes per copy; costs
// follow the example price list (USD per million tokens, per page).

type ModelShape = {
  readonly provider: AppModelUsage["provider"];
  readonly model: string;
  readonly callsPerCopy: number;
  readonly input: number;
  readonly output: number;
  readonly pages: number;
  /** Micro-dollars per token in, per token out, per page. */
  readonly price: readonly [number, number, number] | null;
  readonly failRate: number;
};

const MODEL_SHAPES: readonly ModelShape[] = [
  {
    provider: "openai",
    model: "example-openai-text-model",
    callsPerCopy: 1.15,
    input: 14_000,
    output: 2_500,
    pages: 0,
    price: [1, 8, 0],
    failRate: 0.012,
  },
  {
    provider: "openai",
    model: "example-openai-embedding-model",
    callsPerCopy: 2,
    input: 3_000,
    output: 0,
    pages: 0,
    price: [0.01, 0, 0],
    failRate: 0.002,
  },
  {
    provider: "mistral",
    model: "example-mistral-ocr-model",
    callsPerCopy: 1,
    input: 0,
    output: 0,
    pages: 4,
    price: [0, 0, 1000],
    failRate: 0.008,
  },
  {
    provider: "gemini",
    model: "example-gemini-vision-model",
    callsPerCopy: 0.4,
    input: 5_000,
    output: 600,
    pages: 0,
    price: [0.5, 3, 0],
    failRate: 0.03,
  },
];

const NO_USAGE = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  units: 0,
};

function monthIndex(month: string): number {
  return PROTOTYPE_MONTHS.indexOf(month as (typeof PROTOTYPE_MONTHS)[number]);
}

function usageRows(month: string): AppModelUsage[] {
  const index = monthIndex(month);
  if (index < 0) return [];
  const rows: AppModelUsage[] = [];
  for (const [appIndex, app] of PROTO_APPS.entries()) {
    const copies = app.copies[index] ?? 0;
    if (copies === 0) continue;
    const random = prng(1000 + appIndex * 31 + index);
    for (const shape of MODEL_SHAPES) {
      const calls = Math.round(
        copies * shape.callsPerCopy * (0.95 + random() * 0.1),
      );
      const inputTokens = Math.round(
        calls * shape.input * (0.9 + random() * 0.2),
      );
      const outputTokens = Math.round(
        calls * shape.output * (0.9 + random() * 0.2),
      );
      const units = calls * shape.pages;
      const failedCalls = Math.round(calls * shape.failRate * (0.5 + random()));
      const price = shape.price ?? [0, 0, 0];
      rows.push({
        app: app.app,
        provider: shape.provider,
        model: shape.model,
        calls,
        callsWithoutPrice: 0,
        failedCalls,
        costMicroUsd: Math.round(
          inputTokens * price[0] + outputTokens * price[1] + units * price[2],
        ),
        usage: { ...NO_USAGE, inputTokens, outputTokens, units },
      });
    }
  }
  // A model missing from the price list: counted, without a cost.
  if (index >= 4) {
    const calls = index === 4 ? 9 : 6;
    rows.push({
      app: "studio-lumen-prod",
      provider: "gemini",
      model: "example-gemini-preview-model",
      calls,
      callsWithoutPrice: calls,
      failedCalls: 1,
      costMicroUsd: 0,
      usage: {
        ...NO_USAGE,
        inputTokens: calls * 4800,
        outputTokens: calls * 500,
      },
    });
  }
  return rows;
}

export function protoMonthUsage(month: string): MonthUsage {
  return {
    month,
    rows: usageRows(month),
    priceListVersions: monthIndex(month) < 0 ? [] : ["example-0"],
  };
}

export function protoUsageMonths(): UsageMonth[] {
  return [...PROTOTYPE_MONTHS].reverse().map((month) => {
    const rows = usageRows(month);
    return {
      month,
      calls: rows.reduce((sum, row) => sum + row.calls, 0),
      callsWithoutPrice: rows.reduce(
        (sum, row) => sum + row.callsWithoutPrice,
        0,
      ),
      failedCalls: rows.reduce((sum, row) => sum + row.failedCalls, 0),
      costMicroUsd: rows.reduce((sum, row) => sum + row.costMicroUsd, 0),
    };
  });
}

// Copies: generated per app and month, newest first.

export type ProtoCopy = CopyUsage & {
  /** The cost of the last attempt, the one billed. */
  readonly billedCostMicroUsd: number;
};

const copiesCache = new Map<string, ProtoCopy[]>();

export function copiesOf(app: string, month: string): ProtoCopy[] {
  const key = `${app}/${month}`;
  const cached = copiesCache.get(key);
  if (cached !== undefined) return cached;
  const index = monthIndex(month);
  const appIndex = PROTO_APPS.findIndex((candidate) => candidate.app === app);
  const count = PROTO_APPS[appIndex]?.copies[index] ?? 0;
  const random = prng(7000 + appIndex * 97 + index * 13);
  const days = dayWeights(month);
  const totalWeight = days.reduce((sum, day) => sum + day.weight, 0);
  const copies: ProtoCopy[] = [];
  let dayIndex = 0;
  let before = 0;
  for (let i = 0; i < count; i += 1) {
    const attempts = random() < 0.06 ? 2 + Math.floor(random() * 2) : 1;
    // A few copies cost far more than the others: long documents.
    const perAttempt =
      random() < 0.006
        ? Math.round(180_000 + random() * 240_000)
        : Math.round(30_000 + random() * 32_000);
    const failedCalls = attempts > 1 ? attempts - 1 : random() < 0.02 ? 1 : 0;
    // Copies spread over the days by weight: fewer on weekends.
    const position = ((i + 0.5) / count) * totalWeight;
    while (
      dayIndex < days.length - 1 &&
      before + (days[dayIndex]?.weight ?? 0) < position
    ) {
      before += days[dayIndex]?.weight ?? 0;
      dayIndex += 1;
    }
    const day = days[dayIndex] ?? { start: 0, span: 0, weight: 1 };
    const within = (position - before) / day.weight;
    const first = day.start + Math.floor(day.span * Math.min(within, 0.999));
    const last = first + attempts * 95_000;
    copies.push({
      copyRef:
        app === "demo-interne" && i % 3 === 0 ? "internal" : hexRef(random),
      app,
      attempts,
      calls: attempts * 4 + Math.floor(random() * 2),
      callsWithoutPrice: 0,
      failedCalls,
      costMicroUsd: perAttempt * attempts,
      billedCostMicroUsd: perAttempt,
      firstCallAt: new Date(first).toISOString(),
      lastCallAt: new Date(last).toISOString(),
    });
  }
  copies.reverse();
  copiesCache.set(key, copies);
  return copies;
}

function daysIn(month: string): number {
  const [year = 0, m = 0] = month.split("-").map(Number);
  return new Date(Date.UTC(year, m, 0)).getUTCDate();
}

/** The days of a month so far: their start, working span and weight. */
function dayWeights(
  month: string,
): { start: number; span: number; weight: number }[] {
  const random = prng(500 + monthIndex(month));
  const last =
    month === CURRENT_MONTH
      ? new Date(PROTOTYPE_NOW).getUTCDate()
      : daysIn(month);
  const days = [];
  for (let d = 1; d <= last; d += 1) {
    const start = Date.parse(
      `${month}-${String(d).padStart(2, "0")}T07:00:00Z`,
    );
    const weekday = new Date(start).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const today = month === CURRENT_MONTH && d === last;
    const span = today ? PROTOTYPE_NOW - 3_600_000 - start : 13 * 3_600_000;
    const holiday = month === "2030-01" && d === 1;
    const weight =
      (holiday ? 0 : weekend ? 0.18 : 0.8 + random() * 0.4) *
      (today ? span / (13 * 3_600_000) : 1);
    days.push({ start, span, weight });
  }
  return days;
}

function allCopies(month?: string): ProtoCopy[] {
  const months = month === undefined ? [...PROTOTYPE_MONTHS] : [month];
  return months
    .flatMap((m) => PROTO_APPS.flatMap((app) => copiesOf(app.app, m)))
    .sort((a, b) => b.lastCallAt.localeCompare(a.lastCallAt));
}

// Money: integers all the way (micro-euros, cents, hundredths of credits).

export function microEurOf(microUsd: number): number {
  return Math.round((microUsd * EUR_PER_MILLE_USD) / 1000);
}

/** Credits, in hundredths, a billed cost turns into for this client. */
export function creditsOf(client: ProtoClient, billedMicroUsd: number): number {
  const revenueMicroEur = microEurOf(billedMicroUsd) * client.multiple;
  return Math.round(revenueMicroEur / (client.creditPriceCents * 100));
}

export type ClientMonth = {
  readonly month: string;
  readonly copies: number;
  readonly attempts: number;
  /** Every attempt, what the operator pays. */
  readonly costCents: number;
  readonly creditsHundredths: number;
  /** Credits consumed, at the client's credit price. */
  readonly revenueCents: number;
  readonly marginCents: number;
};

const clientMonthCache = new Map<string, ClientMonth>();

export function clientMonth(client: ProtoClient, month: string): ClientMonth {
  const key = `${client.slug}/${month}`;
  const cached = clientMonthCache.get(key);
  if (cached !== undefined) return cached;
  let copies = 0;
  let attempts = 0;
  let costMicroUsd = 0;
  let creditsHundredths = 0;
  for (const app of client.apps) {
    for (const copy of copiesOf(app.app, month)) {
      costMicroUsd += copy.costMicroUsd;
      if (!app.billed) continue;
      copies += 1;
      attempts += copy.attempts;
      creditsHundredths += creditsOf(client, copy.billedCostMicroUsd);
    }
  }
  const costCents = Math.round(microEurOf(costMicroUsd) / 10_000);
  const revenueCents = Math.round(
    (creditsHundredths * client.creditPriceCents) / 100,
  );
  const result = {
    month,
    copies,
    attempts,
    costCents,
    creditsHundredths,
    revenueCents,
    marginCents: revenueCents - costCents,
  };
  clientMonthCache.set(key, result);
  return result;
}

const MONTH_END: Record<string, string> = {
  "2030-01": "2030-01-31",
  "2030-02": "2030-02-28",
  "2030-03": "2030-03-31",
  "2030-04": "2030-04-30",
  "2030-05": "2030-05-31",
};

const ADJUSTMENTS: Record<
  string,
  readonly { on: string; credits: number; label: string }[]
> = {
  "studio-lumen": [
    {
      on: "2030-03-12",
      credits: 50,
      label: "Geste commercial : copies en échec de février",
    },
  ],
  "cabinet-rive": [
    {
      on: "2030-02-20",
      credits: -12,
      label: "Correction : copies de test facturées en janvier",
    },
  ],
};

/** The credit ledger, newest first, with the balance after each movement. */
export function ledgerOf(slug: string): LedgerMovement[] {
  const client = clientBySlug(slug);
  if (client === undefined) return [];
  const moves: {
    on: string;
    kind: LedgerKind;
    label: string;
    credits: number;
  }[] = [];
  for (const invoice of invoicesOf(slug)) {
    moves.push({
      on: invoice.issuedOn,
      kind: "purchase",
      label: `Achat de crédits, facture ${invoice.number}`,
      credits: invoice.creditsHundredths,
    });
  }
  for (const month of PROTOTYPE_MONTHS) {
    const end = MONTH_END[month];
    moves.push({
      on: end ?? new Date(PROTOTYPE_NOW).toISOString().slice(0, 10),
      kind: "consumption",
      label:
        end === undefined
          ? `Consommation de ${monthLabel(month)}, en cours`
          : `Consommation de ${monthLabel(month)}`,
      credits: -clientMonth(client, month).creditsHundredths,
    });
  }
  for (const adjustment of ADJUSTMENTS[slug] ?? []) {
    moves.push({
      on: adjustment.on,
      kind: "adjustment",
      label: adjustment.label,
      credits: adjustment.credits * 100,
    });
  }
  moves.sort((a, b) => a.on.localeCompare(b.on));
  let balance = 0;
  const ledger = moves.map((move) => {
    balance += move.credits;
    return {
      on: move.on,
      kind: move.kind,
      label: move.label,
      creditsHundredths: move.credits,
      balanceHundredths: balance,
    };
  });
  return ledger.reverse();
}

export type ClientSummary = {
  readonly client: ProtoClient;
  /** The ledger's balance, the current month's consumption so far included. */
  readonly balanceHundredths: number;
  readonly month: ClientMonth;
  readonly history: readonly ClientMonth[];
  readonly invoices: readonly ProtoInvoice[];
  readonly unpaidCents: number;
  readonly overdue: boolean;
  /** Months of consumption the balance still covers, at the last full month. */
  readonly monthsLeft: number;
  readonly health: "ok" | "watch" | "alert";
};

export function clientSummary(
  client: ProtoClient,
  month: string,
): ClientSummary {
  const ledger = ledgerOf(client.slug);
  const balance = ledger[0]?.balanceHundredths ?? 0;
  const invoices = invoicesOf(client.slug);
  const unpaid = invoices.filter((invoice) => invoice.status !== "paid");
  const lastFull = clientMonth(client, "2030-05");
  const monthsLeft =
    lastFull.creditsHundredths > 0 ? balance / lastFull.creditsHundredths : 0;
  const overdue = unpaid.some((invoice) => invoice.status === "overdue");
  return {
    client,
    balanceHundredths: balance,
    month: clientMonth(client, month),
    history: PROTOTYPE_MONTHS.map((m) => clientMonth(client, m)),
    invoices,
    unpaidCents: unpaid.reduce((sum, invoice) => sum + invoice.amountCents, 0),
    overdue,
    monthsLeft,
    health:
      balance < 0 || overdue
        ? "alert"
        : monthsLeft < 2 || unpaid.length > 0
          ? "watch"
          : "ok",
  };
}

export function allClientSummaries(month: string): ClientSummary[] {
  return PROTO_CLIENTS.map((client) => clientSummary(client, month));
}

/** The month's statement of a client: its billed copies, newest first. */
export function statementOf(
  client: ProtoClient,
  month: string,
): { copy: ProtoCopy; creditsHundredths: number; amountCents: number }[] {
  return client.apps
    .filter((app) => app.billed)
    .flatMap((app) => copiesOf(app.app, month))
    .sort((a, b) => b.lastCallAt.localeCompare(a.lastCallAt))
    .map((copy) => {
      const credits = creditsOf(client, copy.billedCostMicroUsd);
      return {
        copy,
        creditsHundredths: credits,
        amountCents: Math.round((credits * client.creditPriceCents) / 100),
      };
    });
}

// The gateway's internal API, stubbed from the same world.

const KEYS: readonly AppKeyListing[] = [
  {
    id: 1,
    app: "atelier-nord-prod",
    createdAt: "2030-01-02T10:12:00Z",
    revokedAt: "2030-03-02T08:30:00Z",
  },
  {
    id: 2,
    app: "atelier-nord-preprod",
    createdAt: "2030-01-02T10:14:00Z",
    revokedAt: null,
  },
  {
    id: 3,
    app: "cabinet-rive-prod",
    createdAt: "2030-01-02T14:02:00Z",
    revokedAt: null,
  },
  {
    id: 4,
    app: "cabinet-rive-preprod",
    createdAt: "2030-01-02T14:03:00Z",
    revokedAt: null,
  },
  {
    id: 5,
    app: "studio-lumen-prod",
    createdAt: "2030-01-02T16:40:00Z",
    revokedAt: null,
  },
  {
    id: 6,
    app: "atelier-nord-prod",
    createdAt: "2030-03-02T08:25:00Z",
    revokedAt: null,
  },
  {
    id: 7,
    app: "demo-interne",
    createdAt: "2030-04-10T09:00:00Z",
    revokedAt: null,
  },
];

export function protoKeys(): AppKeyListing[] {
  return [...KEYS].reverse();
}

/** A made-up app key for the "shown once" state, never stored anywhere. */
export function protoNewKey(): { id: number; app: string; key: string } {
  const random = prng(424242);
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let body = "";
  for (let i = 0; i < 43; i += 1) {
    body += alphabet[Math.floor(random() * alphabet.length)];
  }
  return { id: 8, app: "cabinet-rive-prod", key: `mtr_${body}` };
}

const priceList: PriceList = priceListSchema.parse(
  JSON.parse(
    readFileSync(
      new URL(
        "../../../../gateway/prices/price-list.example.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ),
);

export function protoPriceList(): PriceList {
  return priceList;
}

export const PROTO_PASSKEYS: readonly PasskeyListing[] = [
  {
    id: 1,
    name: "Bitwarden",
    createdAt: "2030-01-02T09:58:00Z",
    lastUsedAt: "2030-06-18T09:40:00Z",
    backedUp: true,
  },
  {
    id: 2,
    name: "Trousseau Apple",
    createdAt: "2030-01-02T10:03:00Z",
    lastUsedAt: "2030-06-02T17:21:00Z",
    backedUp: true,
  },
];

export const PROTO_RECOVERY_CODES_LEFT = 8;

export function createPrototypeGateway(): GatewayClient {
  return {
    async usageMonths() {
      return protoUsageMonths();
    },
    async monthUsage(month) {
      return protoMonthUsage(month);
    },
    async copyUsage({ month, ref }) {
      const copies =
        ref === undefined
          ? allCopies(month)
          : allCopies().filter((copy) => copy.copyRef.includes(ref));
      return {
        copies: copies
          .slice(0, 200)
          .map(({ billedCostMicroUsd: _, ...copy }) => copy),
        truncated: copies.length > 200,
      };
    },
    async usageSummary(month) {
      return protoMonthUsage(month)
        .rows.map((row) =>
          [row.app, row.provider, row.model, row.calls, row.costMicroUsd].join(
            "\t",
          ),
        )
        .join("\n");
    },
    async appKeys() {
      return protoKeys();
    },
    async createAppKey() {
      return protoNewKey();
    },
    async revokeAppKey() {
      return true;
    },
    async priceList() {
      return priceList;
    },
  };
}

/** A few months of the operator's actions, at made-up times. */
export function seedAuditLog(
  auditLog: AuditLog,
  setClock: (time: number) => void,
): void {
  const at = (iso: string) => setClock(Date.parse(iso));
  const entries: [string, AuditActor, string, AuditDetails][] = [
    ["2030-01-02T09:55:00Z", "console", "setup.token_issued", {}],
    [
      "2030-01-02T09:58:00Z",
      "operator",
      "setup.completed",
      { passkey: "Bitwarden" },
    ],
    ["2030-01-02T10:03:00Z", "operator", "passkey.added", { passkeyId: 2 }],
    [
      "2030-01-02T10:12:00Z",
      "operator",
      "app_key.created",
      { keyId: 1, app: "atelier-nord-prod" },
    ],
    [
      "2030-01-02T10:14:00Z",
      "operator",
      "app_key.created",
      { keyId: 2, app: "atelier-nord-preprod" },
    ],
    [
      "2030-01-02T10:20:00Z",
      "operator",
      "client.created",
      { client: "atelier-nord" },
    ],
    [
      "2030-01-02T14:02:00Z",
      "operator",
      "app_key.created",
      { keyId: 3, app: "cabinet-rive-prod" },
    ],
    [
      "2030-01-02T14:03:00Z",
      "operator",
      "app_key.created",
      { keyId: 4, app: "cabinet-rive-preprod" },
    ],
    [
      "2030-01-02T16:40:00Z",
      "operator",
      "app_key.created",
      { keyId: 5, app: "studio-lumen-prod" },
    ],
    [
      "2030-02-01T08:10:00Z",
      "operator",
      "usage.exported",
      { month: "2030-01" },
    ],
    [
      "2030-03-02T08:25:00Z",
      "operator",
      "app_key.created",
      { keyId: 6, app: "atelier-nord-prod" },
    ],
    ["2030-03-02T08:30:00Z", "operator", "app_key.revoked", { keyId: 1 }],
    [
      "2030-03-12T11:00:00Z",
      "operator",
      "ledger.adjusted",
      { client: "studio-lumen", credits: 50 },
    ],
    [
      "2030-04-10T09:00:00Z",
      "operator",
      "app_key.created",
      { keyId: 7, app: "demo-interne" },
    ],
    [
      "2030-05-20T08:45:00Z",
      "operator",
      "invoice.reminded",
      { invoice: "F-2030-006" },
    ],
    ["2030-06-02T17:20:00Z", "anonymous", "sign_in.failed", {}],
    ["2030-06-02T17:21:00Z", "operator", "sign_in.succeeded", { passkeyId: 2 }],
    [
      "2030-06-02T17:30:00Z",
      "operator",
      "invoice.issued",
      { invoice: "F-2030-008", client: "cabinet-rive" },
    ],
    [
      "2030-06-10T08:31:00Z",
      "operator",
      "invoice.reminded",
      { invoice: "F-2030-006" },
    ],
    ["2030-06-18T09:40:00Z", "operator", "sign_in.succeeded", { passkeyId: 1 }],
    ["2030-06-18T09:41:00Z", "operator", "reauth.succeeded", {}],
  ];
  for (const [time, actor, action, details] of entries) {
    at(time);
    auditLog.append(actor, action, details);
  }
}

export type OperatorMonth = {
  readonly month: string;
  readonly revenueCents: number;
  readonly costCents: number;
  readonly marginCents: number;
  readonly copies: number;
};

/** The operator's month: credits consumed by all clients, every cost. */
export function operatorMonth(month: string): OperatorMonth {
  let revenueCents = 0;
  let costCents = 0;
  let copies = 0;
  for (const client of PROTO_CLIENTS) {
    const m = clientMonth(client, month);
    revenueCents += m.revenueCents;
    costCents += m.costCents;
    copies += m.copies;
  }
  for (const app of PROTO_APPS.filter(
    (candidate) => candidate.client === null,
  )) {
    const micro = copiesOf(app.app, month).reduce(
      (sum, copy) => sum + copy.costMicroUsd,
      0,
    );
    costCents += Math.round(microEurOf(micro) / 10_000);
  }
  return {
    month,
    revenueCents,
    costCents,
    marginCents: revenueCents - costCents,
    copies,
  };
}

export function operatorHistory(): OperatorMonth[] {
  return PROTOTYPE_MONTHS.map(operatorMonth);
}

export type ProtoAlert = {
  readonly level: "alert" | "watch" | "info";
  readonly title: string;
  readonly detail: string;
  readonly path: string;
};

/** What needs the operator's attention today. */
export function alertsOf(clients: readonly ClientSummary[]): ProtoAlert[] {
  const alerts: ProtoAlert[] = [];
  for (const summary of clients) {
    const { client } = summary;
    if (summary.balanceHundredths < 0) {
      alerts.push({
        level: "alert",
        title: `${client.name} : solde négatif`,
        detail: `${credits(summary.balanceHundredths, 0)} crédits ; la passerelle ne bloque rien, à vous de vendre des crédits.`,
        path: `/clients/${client.slug}`,
      });
    }
    for (const invoice of summary.invoices) {
      if (invoice.status === "overdue") {
        const late = Math.floor(
          (PROTOTYPE_NOW - Date.parse(`${invoice.dueOn}T00:00:00Z`)) /
            86_400_000,
        );
        alerts.push({
          level: "alert",
          title: `Facture ${invoice.number} en retard de ${late} jours`,
          detail: `${client.name}, ${invoice.reminders.length} relances, la dernière le ${dayLabel(invoice.reminders.at(-1) ?? "")}.`,
          path: `/clients/${client.slug}`,
        });
      } else if (invoice.status === "unpaid") {
        alerts.push({
          level: "watch",
          title: `Facture ${invoice.number} à payer`,
          detail: `${client.name}, échéance le ${dayLabel(invoice.dueOn)}.`,
          path: `/clients/${client.slug}`,
        });
      }
    }
    if (summary.balanceHundredths >= 0 && summary.monthsLeft < 2) {
      alerts.push({
        level: "watch",
        title: `${client.name} : solde bas`,
        detail: "Moins de deux mois de consommation.",
        path: `/clients/${client.slug}`,
      });
    }
  }
  alerts.push({
    level: "watch",
    title: "6 appels sans prix ce mois-ci",
    detail: "example-gemini-preview-model manque à la grille.",
    path: "/prices",
  });
  alerts.push({
    level: "info",
    title: "Une app sans client",
    detail: "demo-interne : sa consommation n'est facturée à personne.",
    path: "/usage",
  });
  const order = { alert: 0, watch: 1, info: 2 };
  return alerts.sort((a, b) => order[a.level] - order[b.level]);
}

// Day by day and copy by copy: what the F variant's charts need. The
// internal API has no such series yet; here they come from the stub copies,
// scaled to the month's totals.

export type UsageDay = {
  readonly day: number;
  readonly costMicroUsd: number;
  readonly copies: number;
  readonly failedCalls: number;
  readonly callsWithoutPrice: number;
};

/** Integers that sum to `total`, in proportion to `weights`. */
function apportion(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0) || 1;
  const raw = weights.map((w) => (w / sum) * total);
  const floors = raw.map(Math.floor);
  let left = total - floors.reduce((s, v) => s + v, 0);
  const order = raw
    .map((value, i) => ({ i, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] = (floors[i] ?? 0) + 1;
    left -= 1;
  }
  return floors;
}

/** Usage per day of the month, so far. */
export function usageDays(month: string): UsageDay[] {
  const count = dayWeights(month).length;
  const copies = Array<number>(count).fill(0);
  const cost = Array<number>(count).fill(0);
  for (const app of PROTO_APPS) {
    for (const copy of copiesOf(app.app, month)) {
      const d = Number(copy.firstCallAt.slice(8, 10)) - 1;
      copies[d] = (copies[d] ?? 0) + 1;
      cost[d] = (cost[d] ?? 0) + copy.costMicroUsd;
    }
  }
  const rows = usageRows(month);
  const totalCost = rows.reduce((s, r) => s + r.costMicroUsd, 0);
  const totalFailed = rows.reduce((s, r) => s + r.failedCalls, 0);
  const totalUnpriced = rows.reduce((s, r) => s + r.callsWithoutPrice, 0);
  // An incident at a provider on the 11th: a third of the month's failures.
  const failedWeights = copies.map((c, i) =>
    i === 10 && month === CURRENT_MONTH ? c * 12 : c,
  );
  // The unpriced model appears on the 12th.
  const unpricedWeights = copies.map((c, i) => (i >= 11 ? c : 0));
  const failed = apportion(totalFailed, failedWeights);
  const unpriced = apportion(totalUnpriced, unpricedWeights);
  const costs = apportion(totalCost, cost);
  return copies.map((c, i) => ({
    day: i + 1,
    costMicroUsd: costs[i] ?? 0,
    copies: c,
    failedCalls: failed[i] ?? 0,
    callsWithoutPrice: unpriced[i] ?? 0,
  }));
}

/** Every copy of the month, its cost and whether it stands out. */
export function copyCosts(month: string): {
  readonly copies: ProtoCopy[];
  readonly meanMicroUsd: number;
  /** Copies above this cost are flagged: three times the mean. */
  readonly thresholdMicroUsd: number;
} {
  const copies = PROTO_APPS.flatMap((app) => copiesOf(app.app, month)).filter(
    (copy) => copy.copyRef !== "internal",
  );
  const mean =
    copies.reduce((s, c) => s + c.costMicroUsd, 0) / Math.max(copies.length, 1);
  return {
    copies,
    meanMicroUsd: Math.round(mean),
    thresholdMicroUsd: Math.round(mean * 3),
  };
}

export type BalancePoint = { readonly day: string; readonly balance: number };

/**
 * A client's balance at the end of each day since January, in hundredths,
 * and where it heads at the pace of the last 30 days.
 */
export function balanceHistory(slug: string): {
  readonly points: BalancePoint[];
  /** Credits per day over the last 30 days, in hundredths. */
  readonly dailyPace: number;
  /** The day the balance reaches zero at that pace, if it is positive. */
  readonly zeroOn: string | null;
  /** The day it went below zero, if it is negative. */
  readonly negativeSince: string | null;
} {
  const client = clientBySlug(slug);
  if (client === undefined) {
    return { points: [], dailyPace: 0, zeroOn: null, negativeSince: null };
  }
  const deltas = new Map<string, number>();
  const add = (day: string, value: number) =>
    deltas.set(day, (deltas.get(day) ?? 0) + value);
  for (const move of ledgerOf(slug)) {
    if (move.kind !== "consumption") add(move.on, move.creditsHundredths);
  }
  const today = new Date(PROTOTYPE_NOW).toISOString().slice(0, 10);
  const since = addDays(today, -30);
  let last30 = 0;
  for (const month of PROTOTYPE_MONTHS) {
    for (const line of statementOf(client, month)) {
      const day = line.copy.lastCallAt.slice(0, 10);
      add(day, -line.creditsHundredths);
      if (day > since) last30 += line.creditsHundredths;
    }
  }
  const points: BalancePoint[] = [];
  let balance = 0;
  let negativeSince: string | null = null;
  for (let day = "2030-01-01"; day <= today; day = addDays(day, 1)) {
    const before = balance;
    balance += deltas.get(day) ?? 0;
    if (balance < 0 && before >= 0) negativeSince = day;
    if (balance >= 0) negativeSince = null;
    points.push({ day, balance });
  }
  const dailyPace = Math.round(last30 / 30);
  const zeroOn =
    balance > 0 && dailyPace > 0
      ? addDays(today, Math.floor(balance / dailyPace))
      : null;
  return { points, dailyPace, zeroOn, negativeSince };
}
