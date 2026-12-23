import type { AuditDetails } from "../audit-log";
import { priceFieldLabel } from "../prices/price-fields";
import {
  formatCents,
  formatCount,
  formatCreditPrice,
  formatCredits,
  formatDay,
  formatMultiple,
  formatRate,
  formatUsdShort,
  monthLabel,
} from "./format";

/** A detail of an audit entry as the operator reads it, in French. */
export type AuditDetailLine = {
  readonly label: string;
  readonly value: string;
};

const REMINDER_KINDS: Readonly<Record<string, string>> = {
  invoice_30: "facture impayée à 30 jours",
  invoice_45: "facture impayée à 45 jours",
  invoice_60: "facture impayée à 60 jours",
  low_balance: "solde sous le seuil",
  threshold_reached: "seuil de blocage atteint",
  credits_restored: "crédits rétablis",
  zero_balance: "solde épuisé",
};

type Formatter = (value: string | number | boolean) => string;

const number =
  (format: (value: number) => string): Formatter =>
  (value) =>
    typeof value === "number" ? format(value) : String(value);
const usd = number((micro) => `${formatUsdShort(micro)} USD`);
const id = number((value) => `n° ${value}`);

/** Each detail's label and how its value reads; others are humanized. */
const FIELDS: Readonly<Record<string, [string, Formatter]>> = {
  app: ["app", String],
  name: ["nom", String],
  number: ["numéro", String],
  creditNote: ["avoir", String],
  month: ["mois", (value) => monthLabel(String(value))],
  paidOn: ["payée le", (value) => formatDay(String(value))],
  checkedOn: ["relevé le", (value) => formatDay(String(value))],
  hundredths: ["crédits", number(formatCredits)],
  creditsHundredths: ["crédits", number(formatCredits)],
  lowBalanceThresholdHundredths: ["seuil d'alerte", number(formatCredits)],
  blockingThresholdHundredths: ["seuil de blocage", number(formatCredits)],
  clients: ["clients", number(formatCount)],
  amountCents: ["montant", number(formatCents)],
  costMultipleThousandths: ["multiple", number(formatMultiple)],
  creditPriceMicroEur: ["prix du crédit", number(formatCreditPrice)],
  microEurPerUsd: ["1 USD en €", number(formatRate)],
  rateDate: ["taux BCE du", (value) => formatDay(String(value))],
  mode: [
    "mode",
    (value) =>
      value === "auto"
        ? "automatique"
        : value === "manual"
          ? "manuel"
          : String(value),
  ],
  microUsd: ["prix", usd],
  safetyCapPerDayMicroUsd: ["plafond sur 24 h", usd],
  safetyCapPer30DaysMicroUsd: ["plafond sur 30 jours", usd],
  reservedCostPerCallMicroUsd: ["coût réservé par appel", usd],
  operations: ["opérations", (value) => String(value)],
  models: ["modèles", (value) => String(value)],
  allowUnpricedModels: [
    "modèles sans prix",
    (value) => (value ? "acceptés" : "refusés"),
  ],
  active: ["actif", (value) => (value ? "oui" : "non")],
  invoiceReminders: [
    "relances des factures",
    (value) => (value ? "activées" : "désactivées"),
  ],
  keyId: ["clé", id],
  signingKeyId: ["clé de signature", id],
  passkeyId: ["passkey", id],
  invoiceId: ["facture", id],
  creditNoteId: ["avoir", id],
  movementId: ["mouvement", id],
  debitMovementId: ["débit rendu", id],
  reportId: ["rapport", id],
  reminderId: ["relance", id],
  draftId: ["brouillon", id],
  kind: ["objet", (value) => REMINDER_KINDS[String(value)] ?? String(value)],
  reports: ["copies", number(formatCount)],
  copies: ["copies", number(formatCount)],
  copyRef: ["copie", String],
  throughUsageId: ["appels jusqu'au n°", String],
  lastReportId: ["dernier rapport débité", id],
  lines: ["lignes", number(formatCount)],
  calls: ["appels", number(formatCount)],
  changes: ["modèles touchés", number(formatCount)],
  codesLeft: ["codes restants", number(formatCount)],
  provider: ["fournisseur", String],
  model: ["modèle", String],
  field: ["prix", (value) => priceFieldLabel(String(value))],
  source: ["page", (value) => String(value)],
  version: ["version", String],
  baseVersion: ["contre la version", String],
  commit: ["commit", (value) => String(value).slice(0, 12)],
  topic: ["point", String],
};

/** `fooBarId` as `foo bar id`: no raw name in the journal. */
function humanize(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

/**
 * The details of an audit entry in French, each value formatted; a client
 * id names the client when it is known.
 */
export function auditDetailLines(
  details: AuditDetails,
  clientName: (id: number) => string | null,
): AuditDetailLine[] {
  return Object.entries(details).map(([name, value]) => {
    if (value === null) return { label: humanize(name), value: "—" };
    if (name === "clientId") {
      const known = typeof value === "number" ? clientName(value) : null;
      return { label: "client", value: known ?? `n° ${value}` };
    }
    const field = FIELDS[name];
    if (field === undefined) {
      return { label: humanize(name), value: String(value) };
    }
    return { label: field[0], value: field[1](value) };
  });
}
