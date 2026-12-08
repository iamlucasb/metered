/** @jsxImportSource hono/jsx */
import {
  commitSchema,
  PROVIDERS,
  type Provider,
} from "@iamlucasb/metered-protocol";
import type { Context, Hono } from "hono";
import type { GatewayClient } from "../gateway-client";
import { CatalogUnavailableError } from "../prices/models-dev";
import type { AddedModel, PriceBook } from "../prices/price-book";
import { ownPriceInputSchema } from "../prices/price-book";
import { parseAddedModel } from "../prices/prices-command";
import type { AdminEnv } from "./admin-env";
import type { BillingRouteTools } from "./billing-routes";
import { dayIn, parseDecimal } from "./format";
import type { Notice } from "./layout";
import {
  DraftView,
  OWN_PRICE_FIELDS,
  OWN_TIER_FIELDS,
  type OwnPriceForm,
  OwnPriceView,
  PricesAdvancedView,
  PricesView,
} from "./price-views";

/** What the price routes borrow from the admin app. */
export type PriceRouteTools = Pick<
  BillingRouteTools,
  "render" | "pageSession" | "recentCheckRedirect" | "now"
>;

/** « Avancé »: drafts, own prices and the check's details. */
const ADVANCED = "/prices/advanced";

/** The messages a redirect names in its query, `?ok=` or `?error=`. */
const NOTICES: Record<string, Notice> = {
  "own-price": {
    kind: "success",
    text: "Prix fixé : il entre dans la grille au prochain brouillon approuvé.",
  },
  "own-price-removed": {
    kind: "success",
    text: "Prix retiré.",
  },
  discarded: { kind: "success", text: "Brouillon écarté." },
  checked: {
    kind: "info",
    text: "Contrôle fait.",
  },
  commit: {
    kind: "error",
    text: "Commit : 40 caractères (0-9, a-f), ou vide.",
  },
  added: {
    kind: "error",
    text: "Un modèle par ligne : fournisseur/modèle@région (openai, gemini, mistral).",
  },
  catalog: {
    kind: "error",
    text: "models.dev illisible : aucun brouillon créé.",
  },
  stale: {
    kind: "error",
    text: "La grille a changé depuis ce brouillon : importez-en un nouveau.",
  },
  conflict: {
    kind: "error",
    text: "La passerelle a déjà cette version avec d'autres prix : rien n'a changé.",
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

/** The form as typed, every field a string. */
function ownPriceForm(fields: Record<string, unknown>): OwnPriceForm {
  const text = (name: string) => {
    const value = fields[name];
    return typeof value === "string" ? value.trim().slice(0, 500) : "";
  };
  return {
    provider: text("provider"),
    model: text("model"),
    prices: Object.fromEntries(
      OWN_PRICE_FIELDS.map(([field]) => [field, text(`price.${field}`)]),
    ),
    aboveInputTokens: text("aboveInputTokens"),
    tier: Object.fromEntries(
      OWN_TIER_FIELDS.map(([field]) => [field, text(`tier.${field}`)]),
    ),
    source: text("source"),
    checkedOn: text("checkedOn"),
    note: text("note"),
    focus: "",
  };
}

/** The prices typed, as fields and USD text: the base ones, then the tier's. */
function typedPrices(form: OwnPriceForm): [string, string][] {
  const base = Object.entries(form.prices).filter(([, price]) => price !== "");
  const tier = Object.entries(form.tier)
    .filter(([, price]) => price !== "")
    .map(([field, price]): [string, string] => [
      `tiers.${form.aboveInputTokens}.${field}`,
      price,
    ]);
  return [...base, ...tier];
}

/**
 * The price list screen: the active version and its update from models.dev;
 * under « Avancé », drafts, own prices and checks.
 */
export function addPriceRoutes(
  app: Hono<AdminEnv>,
  dependencies: {
    readonly prices: PriceBook;
    readonly gateway: Pick<GatewayClient, "priceList">;
  },
  tools: PriceRouteTools,
) {
  const { prices, gateway } = dependencies;
  const today = () => dayIn(tools.now());

  /** The open drafts against the active list. */
  function openDrafts(activeVersion: string) {
    return prices
      .drafts()
      .filter(
        (draft) =>
          draft.status === "draft" && draft.baseVersion === activeVersion,
      );
  }

  app.get("/prices", async (c) => {
    const priceList = await gateway.priceList();
    return tools.render(
      c,
      <PricesView
        session={tools.pageSession(c)}
        priceList={priceList}
        ownPrices={prices.ownPrices()}
        openDrafts={openDrafts(priceList.version)}
        notice={noticeOf(c)}
      />,
    );
  });

  app.get("/prices/advanced", async (c) => {
    const priceList = await gateway.priceList();
    const lacking = new Set(
      openDrafts(priceList.version)
        .filter((draft) => prices.lacksOwnPrices(draft))
        .map((d) => d.id),
    );
    let notice = noticeOf(c);
    if (c.req.query("ok") === "own-price" && lacking.size > 0) {
      notice = {
        kind: "success",
        text: `Prix fixé. Absent du brouillon n° ${[...lacking].join(", n° ")} : réimportez-le.`,
      };
    }
    return tools.render(
      c,
      <PricesAdvancedView
        session={tools.pageSession(c)}
        priceList={priceList}
        ownPrices={prices.ownPrices()}
        drafts={prices.drafts()}
        lackingOwnPrices={lacking}
        check={prices.lastCheck()}
        notice={notice}
      />,
    );
  });

  app.post("/prices/import", async (c) => {
    const {
      commit: commitField,
      added: addedField,
      from,
    } = await c.req.parseBody();
    // « Mettre à jour depuis models.dev » posts from the price list; the
    // import with a commit and added models, from « Avancé ».
    const back = from === "advanced" ? ADVANCED : "/prices";
    const commitText =
      typeof commitField === "string" ? commitField.trim() : "";
    if (commitText !== "" && !commitSchema.safeParse(commitText).success) {
      return c.redirect(`${back}?error=commit`, 303);
    }
    const lines = (typeof addedField === "string" ? addedField : "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const added: AddedModel[] = [];
    for (const line of lines.slice(0, 50)) {
      const model = parseAddedModel(line);
      if (model === null) return c.redirect(`${back}?error=added`, 303);
      added.push(model);
    }
    try {
      const commit =
        commitText === "" ? await prices.latestCommit() : commitText;
      const draft = await prices.importDraft({ commit, added });
      return c.redirect(`/prices/drafts/${draft.id}`, 303);
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        return c.redirect(`${back}?error=catalog`, 303);
      }
      throw error;
    }
  });

  app.post("/prices/drafts", async (c) => {
    const draft = await prices.draftFromOwnPrices();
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
        lacksOwnPrices={prices.lacksOwnPrices(draft)}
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
    return c.redirect(`${ADVANCED}?ok=discarded`, 303);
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
          prices: {},
          aboveInputTokens:
            /^tiers\.(\d+)\./.exec(c.req.query("field") ?? "")?.[1] ?? "",
          tier: {},
          source: "",
          checkedOn: today(),
          note: "",
          focus: (c.req.query("field") ?? "input").slice(0, 40),
        }}
        error={null}
      />,
    );
  });

  app.post("/prices/own", async (c) => {
    const form = ownPriceForm(await c.req.parseBody());
    const typed = typedPrices(form);
    const tierOk =
      Object.values(form.tier).every((price) => price === "") ||
      /^[1-9]\d{0,9}$/.test(form.aboveInputTokens);
    const parsed = typed.map(([field, price]) =>
      ownPriceInputSchema.safeParse({
        provider: form.provider,
        model: form.model,
        field,
        microUsd: parseDecimal(price, 6),
        source: form.source,
        checkedOn: form.checkedOn,
        note: form.note,
      }),
    );
    const valid = parsed.flatMap((result) =>
      result.success ? [result.data] : [],
    );
    if (typed.length === 0 || !tierOk || valid.length !== typed.length) {
      return tools.render(
        c,
        <OwnPriceView
          session={tools.pageSession(c)}
          form={form}
          error={
            typed.length === 0
              ? "Indiquez au moins un prix."
              : "Vérifiez le modèle, les prix (USD), le palier, la page officielle (https) et la date."
          }
        />,
        400,
      );
    }
    for (const price of valid) prices.setOwnPrice(price);
    return c.redirect(`${ADVANCED}?ok=own-price`, 303);
  });

  app.post("/prices/drafts/:id/reimport", async (c) => {
    const draft = prices.draft(Number(c.req.param("id")));
    if (draft === null || draft.status !== "draft") {
      return c.redirect(`${ADVANCED}?error=not-open`, 303);
    }
    const active = await gateway.priceList();
    // The models the draft added to the active list, with their region.
    const added = draft.entries
      .filter(
        (entry) =>
          !active.models.some(
            (model) =>
              model.provider === entry.provider && model.model === entry.model,
          ),
      )
      .map(({ provider, model, region }) => ({ provider, model, region }));
    try {
      const fresh =
        draft.commit === null
          ? await prices.draftFromOwnPrices()
          : await prices.importDraft({ commit: draft.commit, added });
      prices.discard(draft.id);
      return c.redirect(`/prices/drafts/${fresh.id}`, 303);
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        return c.redirect(`${ADVANCED}?error=catalog`, 303);
      }
      throw error;
    }
  });

  app.post("/prices/own/:id/remove", (c) => {
    prices.removeOwnPrice(Number(c.req.param("id")));
    return c.redirect(`${ADVANCED}?ok=own-price-removed`, 303);
  });

  app.post("/prices/check", async (c) => {
    await prices.checkDrift();
    return c.redirect(`${ADVANCED}?ok=checked`, 303);
  });
}
