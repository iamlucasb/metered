import {
  commitSchema,
  PROVIDERS,
  type Provider,
} from "@iamlucasb/metered-protocol";
import { CatalogUnavailableError } from "./models-dev";
import type { AddedModel, PriceBook, PriceDraft } from "./price-book";

export type PricesCommandResult = { exitCode: 0 | 1; output: string };

const USAGE =
  "Usage: bun run prices:import --commit <40 hexadecimal digits> [--add <provider>/<model>[@<region>]]...";

const ADDED_MODEL =
  /^([a-z]+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:@([a-z][a-z0-9-]{1,30}))?$/;

/** `provider/model[@region]`, as typed by the operator; null otherwise. */
export function parseAddedModel(text: string): AddedModel | null {
  const match = ADDED_MODEL.exec(text.trim());
  const provider = match?.[1] as Provider | undefined;
  if (match === null || !PROVIDERS.includes(provider as Provider)) return null;
  return {
    provider: provider as Provider,
    model: match[2] ?? "",
    region: match[3] ?? null,
  };
}

/** Micro-dollars as plain USD, for the console. */
const usd = (micro: number | null) =>
  micro === null ? "-" : String(micro / 1_000_000);

function describeDraft(draft: PriceDraft): string {
  const lines = [
    `Draft ${draft.id}, against the active list ${draft.baseVersion}, from models.dev at ${draft.commit}:`,
  ];
  for (const entry of draft.entries) {
    const region = entry.region === null ? "" : ` (${entry.region})`;
    const absent = entry.catalog === "absent" ? ", not in the catalog" : "";
    const incomplete = entry.incomplete ? ", incomplete: left out" : "";
    lines.push(
      `${entry.provider} ${entry.model}${region}: ${entry.status}${absent}${incomplete}`,
    );
    for (const field of entry.fields) {
      if (field.kind === "same") continue;
      lines.push(
        field.kind === "missing"
          ? `  ${field.field}: missing from the catalog, ${usd(field.active)} kept`
          : `  ${field.field}: ${field.kind}, ${usd(field.active)} -> ${usd(field.proposed)}${field.own === null ? "" : " (your own price)"}`,
      );
    }
    for (const change of entry.upcoming) {
      const fields = Object.entries(change.fields)
        .map(([field, value]) => `${field} ${usd(value)}`)
        .join(", ");
      lines.push(`  from ${change.effectiveOn}: ${fields}`);
    }
    for (const note of entry.notes) lines.push(`  note: ${note}`);
  }
  lines.push(
    "",
    "Nothing is applied: approve the draft in the admin, « Grille de prix ».",
  );
  return lines.join("\n");
}

/**
 * `prices:import`: drafts the active price list with models.dev's prices
 * at a pinned commit (ADR 0028), and prints the draft's differences.
 * Nothing is applied: the operator approves the draft in the admin.
 */
export async function runPricesImport(
  args: readonly string[],
  book: Pick<PriceBook, "importDraft">,
): Promise<PricesCommandResult> {
  let commit: string | null = null;
  const added: AddedModel[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const [name, value] = [args[i], args[i + 1] ?? ""];
    if (name === "--commit" && commitSchema.safeParse(value).success) {
      commit = value;
      continue;
    }
    const model = name === "--add" ? parseAddedModel(value) : null;
    if (model === null) return { exitCode: 1, output: USAGE };
    added.push(model);
  }
  if (commit === null) return { exitCode: 1, output: USAGE };
  try {
    const draft = await book.importDraft({ commit, added }, "console");
    return { exitCode: 0, output: describeDraft(draft) };
  } catch (error) {
    if (error instanceof CatalogUnavailableError) {
      return {
        exitCode: 1,
        output: `models.dev could not be read (${error.reason}): nothing was drafted.`,
      };
    }
    throw error;
  }
}
