import {
  type AppKeyLimits,
  type AppKeyListing,
  appKeyLimitsSchema,
  PROVIDER_OPERATIONS,
  providerModelSchema,
} from "@iamlucasb/metered-protocol";
import type { AuditLog } from "../audit-log";
import type { GatewayClient } from "../gateway-client";
import { formatUsdShort, parseDecimal } from "./format";
import type { KeyLimitsFields } from "./operation-views";

/** A key's limits as the form shows them. */
export function keyLimitsFieldsOf(limits: AppKeyLimits): KeyLimitsFields {
  return {
    safetyCapPerDay: formatUsdShort(limits.safetyCapPerDayMicroUsd),
    safetyCapPer30Days: formatUsdShort(limits.safetyCapPer30DaysMicroUsd),
    reservedCostPerCall: formatUsdShort(limits.reservedCostPerCallMicroUsd),
    operationsMode: limits.operations === null ? "all" : "listed",
    operations: limits.operations ?? [],
    models: (limits.models ?? []).join("\n"),
    allowUnpricedModels: limits.allowUnpricedModels,
  };
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/**
 * Reads the limits form, posted with every value of a repeated field: the
 * fields as typed, and the limits, or why they are refused, in French.
 */
export function parseKeyLimitsForm(form: Record<string, unknown>): {
  readonly fields: KeyLimitsFields;
  readonly limits: AppKeyLimits | null;
  readonly errors: readonly string[];
} {
  const {
    operation: checked,
    safetyCapPerDay,
    safetyCapPer30Days,
    reservedCostPerCall,
    operationsMode,
    models: modelLines,
    allowUnpricedModels,
  } = form;
  const operations = (Array.isArray(checked) ? checked : [checked]).filter(
    (value): value is string => typeof value === "string",
  );
  const fields: KeyLimitsFields = {
    safetyCapPerDay: text(safetyCapPerDay).trim().slice(0, 40),
    safetyCapPer30Days: text(safetyCapPer30Days).trim().slice(0, 40),
    reservedCostPerCall: text(reservedCostPerCall).trim().slice(0, 40),
    operationsMode: operationsMode === "listed" ? "listed" : "all",
    operations,
    models: text(modelLines).slice(0, 20_000),
    allowUnpricedModels: allowUnpricedModels === "yes",
  };
  const errors: string[] = [];
  const usd = (value: string, label: string) => {
    const micro = parseDecimal(value, 6);
    if (micro === null || micro <= 0) {
      errors.push(`${label} : un montant positif, six décimales au plus.`);
    }
    return micro ?? 0;
  };
  const day = usd(fields.safetyCapPerDay, "Plafond sur 24 h");
  const month = usd(fields.safetyCapPer30Days, "Plafond sur 30 jours");
  const reserved = usd(fields.reservedCostPerCall, "Coût réservé");
  const models = fields.models.split(/[\s,]+/).filter((model) => model !== "");
  const unknown = models.filter(
    (model) => !providerModelSchema.safeParse(model).success,
  );
  if (unknown.length > 0) {
    errors.push(
      `Modèles à écrire fournisseur/modèle (openai, gemini ou mistral) : ${unknown.join(", ")}.`,
    );
  }
  const listed = PROVIDER_OPERATIONS.filter((operation) =>
    operations.includes(operation),
  );
  if (errors.length === 0) {
    const parsed = appKeyLimitsSchema.safeParse({
      safetyCapPerDayMicroUsd: day,
      safetyCapPer30DaysMicroUsd: month,
      reservedCostPerCallMicroUsd: reserved,
      operations: fields.operationsMode === "all" ? null : listed,
      models: models.length === 0 ? null : [...new Set(models)],
      allowUnpricedModels: fields.allowUnpricedModels,
    });
    if (parsed.success) return { fields, limits: parsed.data, errors };
    errors.push(
      "Le coût réservé doit tenir dans le plafond sur 24 h, et le plafond sur 24 h dans celui sur 30 jours.",
    );
  }
  return { fields, limits: null, errors };
}

/**
 * Sets a key's limits on the gateway and journals them; false when no
 * active key has this id.
 */
export async function saveKeyLimits(
  dependencies: {
    readonly gateway: Pick<GatewayClient, "setAppKeyLimits">;
    readonly auditLog: AuditLog;
  },
  listing: AppKeyListing,
  limits: AppKeyLimits,
): Promise<boolean> {
  if (!(await dependencies.gateway.setAppKeyLimits(listing.id, limits))) {
    return false;
  }
  dependencies.auditLog.append("operator", "app_key.limits_set", {
    keyId: listing.id,
    app: listing.app,
    safetyCapPerDayMicroUsd: limits.safetyCapPerDayMicroUsd,
    safetyCapPer30DaysMicroUsd: limits.safetyCapPer30DaysMicroUsd,
    reservedCostPerCallMicroUsd: limits.reservedCostPerCallMicroUsd,
    operations: limits.operations?.join(", ") ?? null,
    models: limits.models?.join(", ") ?? null,
    allowUnpricedModels: limits.allowUnpricedModels,
  });
  return true;
}
