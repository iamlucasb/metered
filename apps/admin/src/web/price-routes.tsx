/** @jsxImportSource hono/jsx */
import { commitSchema, PROVIDERS, type Provider } from "@metered/protocol";
import type { Context, Hono } from "hono";
import type { GatewayClient } from "../gateway-client";
import { CatalogUnavailableError } from "../prices/models-dev";
import type { AddedModel, PriceBook } from "../prices/price-book";
import { priceOverrideInputSchema } from "../prices/price-book";
import { parseAddedModel } from "../prices/prices-command";
import type { AdminEnv } from "./admin-env";
import type { BillingRouteTools } from "./billing-routes";
import { parseDecimal } from "./format";
import type { Notice } from "./layout";
import {
  DraftView,
  type OwnPriceForm,
  OwnPriceView,
  PricesView,
} from "./price-views";

/** What the price routes borrow from the admin app. */
export type PriceRouteTools = Pick<
  BillingRouteTools,
  "render" | "pageSession" | "recentCheckRedirect" | "now"
>;

/** The messages a redirect names in its query, `?ok=` or `?error=`. */
const NOTICES: Record<string, Notice> = {
  "own-price": {
    kind: "success",
    text: "Prix fixé : il entrera dans la grille au prochain brouillon approuvé.",
  },
  "own-price-removed": {
    kind: "success",
    text: "Prix retiré : le prochain import reprendra celui de models.dev.",
  },
  discarded: { kind: "success", text: "Brouillon écarté." },
  checked: {
    kind: "info",
    text: "Contrôle fait : voir « Contrôle models.dev ». La grille en service n'a pas changé.",
  },
  commit: {
    kind: "error",
    text: "Le commit doit être un hash complet de 40 caractères (0-9, a-f), ou vide pour le dernier.",
  },
  added: {
    kind: "error",
    text: "Un modèle en plus par ligne : fournisseur/modèle@région, fournisseur parmi openai, gemini, mistral.",
  },
  catalog: {
    kind: "error",
    text: "models.dev n'a pas pu être lu : aucun brouillon créé, la grille en service n'a pas changé.",
  },
  stale: {
    kind: "error",
    text: "La grille en service a changé depuis ce brouillon : importez-en un nouveau.",
  },
  conflict: {
    kind: "error",
    text: "La passerelle tient déjà cette version avec d'autres prix : rien n'a changé.",
  },
  "not-open": {
    kind: "error",
    text: "Ce brouillon est déjà approuvé ou écarté.",
  },
};

function noticeOf(c: Context<AdminEnv>): Notice | null {
  if (c.req.query("ok") === "approved") {
    const version = c.req.query("version") ?? "";
    return {
      kind: "success",
      text: `Brouillon approuvé : la version ${/^[\w.-]{1,64}$/.test(version) ? version : ""} est active sur la passerelle.`,
    };
  }
  const key = c.req.query("ok") ?? c.req.query("error");
  return key === undefined ? null : (NOTICES[key] ?? null);
}

const TOKEN_FIELD = /^(?:input|cachedInput|cacheWrite|output)$/;

/** The form as typed, every field a string. */
function ownPriceForm(fields: Record<string, unknown>): OwnPriceForm {
  const text = (name: string) => {
    const value = fields[name];
    return typeof value === "string" ? value.trim().slice(0, 500) : "";
  };
  return {
    provider: text("provider"),
    model: text("model"),
    field: text("field"),
    aboveInputTokens: text("aboveInputTokens"),
    price: text("price"),
    source: text("source"),
    checkedOn: text("checkedOn"),
    note: text("note"),
  };
}

/** The price list screen: the active version, drafts, own prices, checks. */
export function addPriceRoutes(
  app: Hono<AdminEnv>,
  dependencies: {
    readonly prices: PriceBook;
    readonly gateway: Pick<GatewayClient, "priceList">;
  },
  tools: PriceRouteTools,
) {
  const { prices, gateway } = dependencies;
  const today = () => new Date(tools.now()).toISOString().slice(0, 10);

  app.get("/prices", async (c) =>
    tools.render(
      c,
      <PricesView
        session={tools.pageSession(c)}
        priceList={await gateway.priceList()}
        overrides={prices.overrides()}
        drafts={prices.drafts()}
        check={prices.lastCheck()}
        notice={noticeOf(c)}
      />,
    ),
  );

  app.post("/prices/import", async (c) => {
    const { commit: commitField, added: addedField } = await c.req.parseBody();
    const commitText =
      typeof commitField === "string" ? commitField.trim() : "";
    if (commitText !== "" && !commitSchema.safeParse(commitText).success) {
      return c.redirect("/prices?error=commit", 303);
    }
    const lines = (typeof addedField === "string" ? addedField : "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const added: AddedModel[] = [];
    for (const line of lines.slice(0, 50)) {
      const model = parseAddedModel(line);
      if (model === null) return c.redirect("/prices?error=added", 303);
      added.push(model);
    }
    try {
      const commit =
        commitText === "" ? await prices.latestCommit() : commitText;
      const draft = await prices.importDraft({ commit, added });
      return c.redirect(`/prices/drafts/${draft.id}`, 303);
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        return c.redirect("/prices?error=catalog", 303);
      }
      throw error;
    }
  });

  app.post("/prices/drafts", async (c) => {
    const draft = await prices.draftFromOverrides();
    return c.redirect(`/prices/drafts/${draft.id}`, 303);
  });

  app.get("/prices/drafts/:id", async (c) => {
    const draft = prices.draft(Number(c.req.param("id")));
    if (draft === null) return c.notFound();
    const active = await gateway.priceList();
    return tools.render(
      c,
      <DraftView
        session={tools.pageSession(c)}
        draft={draft}
        activeVersion={active.version}
        notice={noticeOf(c)}
      />,
    );
  });

  app.post("/prices/drafts/:id/approve", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id < 1) return c.notFound();
    const redirect = tools.recentCheckRedirect(c, `/prices/drafts/${id}`);
    if (redirect !== null) return redirect;
    const outcome = await prices.approve(id);
    if (outcome.kind === "approved") {
      return c.redirect(
        `/prices?ok=approved&version=${encodeURIComponent(outcome.version)}`,
        303,
      );
    }
    const error = outcome.kind === "not_open" ? "not-open" : outcome.kind;
    return c.redirect(`/prices/drafts/${id}?error=${error}`, 303);
  });

  app.post("/prices/drafts/:id/discard", (c) => {
    prices.discard(Number(c.req.param("id")));
    return c.redirect("/prices?ok=discarded", 303);
  });

  app.get("/prices/own", (c) => {
    const provider = c.req.query("provider") ?? "";
    return tools.render(
      c,
      <OwnPriceView
        session={tools.pageSession(c)}
        form={{
          provider: PROVIDERS.includes(provider as Provider)
            ? provider
            : "openai",
          model: (c.req.query("model") ?? "").slice(0, 128),
          field: (c.req.query("field") ?? "input").replace(/^tiers\.\d+\./, ""),
          aboveInputTokens:
            /^tiers\.(\d+)\./.exec(c.req.query("field") ?? "")?.[1] ?? "",
          price: "",
          source: "",
          checkedOn: today(),
          note: "",
        }}
        error={null}
      />,
    );
  });

  app.post("/prices/own", async (c) => {
    const form = ownPriceForm(await c.req.parseBody());
    const above = form.aboveInputTokens;
    const tierOk = above === "" || /^[1-9]\d{0,9}$/.test(above);
    const field = above === "" ? form.field : `tiers.${above}.${form.field}`;
    const microUsd = parseDecimal(form.price, 6);
    const parsed = priceOverrideInputSchema.safeParse({
      provider: form.provider,
      model: form.model,
      field,
      microUsd,
      source: form.source,
      checkedOn: form.checkedOn,
      note: form.note,
    });
    if (
      !parsed.success ||
      !tierOk ||
      (above !== "" && !TOKEN_FIELD.test(form.field))
    ) {
      return tools.render(
        c,
        <OwnPriceView
          session={tools.pageSession(c)}
          form={form}
          error="Vérifiez le modèle, le prix (USD, six décimales au plus), la page officielle (https), la date, et qu'un palier ne porte que sur un prix par token."
        />,
        400,
      );
    }
    prices.setOverride(parsed.data);
    return c.redirect("/prices?ok=own-price", 303);
  });

  app.post("/prices/own/:id/remove", (c) => {
    prices.removeOverride(Number(c.req.param("id")));
    return c.redirect("/prices?ok=own-price-removed", 303);
  });

  app.post("/prices/check", async (c) => {
    await prices.checkDrift();
    return c.redirect("/prices?ok=checked", 303);
  });
}
