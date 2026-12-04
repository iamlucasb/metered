/** @jsxImportSource hono/jsx */
import type {
  ModelPrice,
  PriceList,
  Provider,
} from "@iamlucasb/metered-protocol";
import type {
  DraftEntry,
  DriftCheck,
  DriftFinding,
  FieldChange,
  OwnPrice,
  PriceDraft,
} from "../prices/price-book";
import {
  type PriceField,
  priceFieldLabel,
  priceFieldsOf,
} from "../prices/price-fields";
import {
  formatCount,
  formatCountOf,
  formatDateTime,
  formatDay,
  formatPrice,
} from "./format";
import {
  ActionForm,
  type Notice,
  Page,
  type PageSession,
  Panel,
} from "./layout";
import { PROVIDER_LABELS } from "./usage-totals";

const CATALOG_TREE = "https://github.com/anomalyco/models.dev/tree";

/** Integer micro-dollars as USD, without trailing zeros; `—` for none. */
function MicroPrice(props: { micro: number | null | undefined }) {
  if (props.micro === null || props.micro === undefined) {
    return <span class="dim">—</span>;
  }
  return <>{formatPrice(props.micro / 1_000_000)}</>;
}

function CommitLink(props: { commit: string }) {
  return (
    <a
      class="mono"
      href={`${CATALOG_TREE}/${props.commit}`}
      rel="noreferrer noopener"
      target="_blank"
    >
      {props.commit.slice(0, 12)}
    </a>
  );
}

function ModelName(props: {
  provider: Provider;
  model: string;
  region: string | null | undefined;
}) {
  return (
    <>
      <span class="dim">{PROVIDER_LABELS[props.provider]}</span>{" "}
      <code>{props.model}</code>
      {props.region !== null && props.region !== undefined && (
        <span class="badge badge-info">{props.region}</span>
      )}
    </>
  );
}

const ownPriceHref = (provider: Provider, model: string, field?: string) =>
  `/prices/own?${new URLSearchParams({
    provider,
    model,
    ...(field !== undefined && { field }),
  }).toString()}`;

/** A token price, `=` when the list leaves it to the input price. */
function TokenCell(props: {
  fields: ReadonlyMap<PriceField, number>;
  field: PriceField;
  own: ReadonlySet<PriceField>;
  fallback?: string;
}) {
  const value = props.fields.get(props.field);
  return (
    <td class="num">
      {value === undefined ? (
        (props.fallback ?? "")
      ) : (
        <MicroPrice micro={value} />
      )}
      {props.own.has(props.field) && (
        <span class="own-mark" title="votre prix">
          ●
        </span>
      )}
    </td>
  );
}

/** Tiers and batch prices, in a line each. */
function MoreCell(props: { price: ModelPrice }) {
  const tiers = props.price.tiers ?? [];
  const batch = props.price.batch?.perMillionTokens;
  return (
    <td class="wrap">
      {tiers.map((tier) => (
        <div class="dim">
          au-delà de {formatCount(tier.aboveInputTokens)} tokens d'entrée :
          entrée {formatPrice(tier.perMillionTokens.input)}, sortie{" "}
          {formatPrice(tier.perMillionTokens.output)}
        </div>
      ))}
      {batch !== undefined && (
        <div class="dim">
          batch : entrée {formatPrice(batch.input)}, sortie{" "}
          {formatPrice(batch.output)}
        </div>
      )}
    </td>
  );
}

function ActiveListPanel(props: {
  priceList: PriceList;
  ownPrices: readonly OwnPrice[];
}) {
  const list = props.priceList;
  const toConfirm = list.models.filter((m) => m.toConfirm).length;
  const ownFields = (price: ModelPrice) =>
    new Set(
      props.ownPrices
        .filter(
          (own) => own.provider === price.provider && own.model === price.model,
        )
        .map((own) => own.field),
    );
  return (
    <Panel
      title="Grille en service"
      meta={
        <span>
          <code>{list.version}</code> active sur la passerelle, {list.currency},{" "}
          {list.models.length} modèles
          {toConfirm > 0 && (
            <>
              , <span class="warn">dont {toConfirm} à confirmer</span>
            </>
          )}
        </span>
      }
    >
      <p class="panel-note hint">
        La référence : la passerelle facture avec cette version. Prix en USD par
        million de tokens, ou par page ; « = » : au prix de l'entrée ; ● : votre
        prix.
        {list.importedFrom !== undefined && (
          <>
            {" "}
            Prix importés de models.dev (licence MIT) au commit{" "}
            <CommitLink commit={list.importedFrom.commit} />.
          </>
        )}
      </p>
      <table>
        <thead>
          <tr>
            <th>Modèle</th>
            <th class="num">Entrée</th>
            <th class="num">En cache</th>
            <th class="num">Écriture cache</th>
            <th class="num">Sortie</th>
            <th class="num">Par page</th>
            <th>Paliers, batch</th>
            <th>Source, relevé le</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.models.map((price) => {
            const fields = priceFieldsOf(price);
            const own = ownFields(price);
            const tokens = price.perMillionTokens !== undefined;
            return (
              <tr class={price.toConfirm ? "to-confirm" : undefined}>
                <td class="wrap">
                  <ModelName
                    provider={price.provider}
                    model={price.model}
                    region={price.region}
                  />
                  {price.toConfirm && (
                    <span class="badge badge-warn">à confirmer</span>
                  )}
                  {(price.aliases ?? []).map((alias) => (
                    <div class="alias">
                      <code>{alias}</code>
                    </div>
                  ))}
                </td>
                <TokenCell fields={fields} field="input" own={own} />
                <TokenCell
                  fields={fields}
                  field="cachedInput"
                  own={own}
                  fallback={tokens ? "=" : ""}
                />
                <TokenCell
                  fields={fields}
                  field="cacheWrite"
                  own={own}
                  fallback={tokens ? "=" : ""}
                />
                <TokenCell fields={fields} field="output" own={own} />
                <TokenCell fields={fields} field="page" own={own} />
                <MoreCell price={price} />
                <td class="wrap">
                  <a
                    href={price.source}
                    rel="noreferrer noopener"
                    target="_blank"
                  >
                    {new URL(price.source).hostname}
                  </a>{" "}
                  <span class="mono dim">{formatDay(price.checkedOn)}</span>
                </td>
                <td class="actions">
                  <a
                    class="button secondary small"
                    href={ownPriceHref(price.provider, price.model)}
                  >
                    Fixer ce prix moi-même
                  </a>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Panel>
  );
}

const FINDING_DATE = (finding: DriftFinding) =>
  finding.effectiveOn === null
    ? ""
    : `à partir du ${formatDay(finding.effectiveOn)}`;

function CheckPanel(props: {
  check: DriftCheck | null;
  activeVersion: string;
  session: PageSession;
}) {
  const check = props.check;
  return (
    <Panel
      title="Contrôle models.dev"
      id="check"
      meta={
        <ActionForm
          action="/prices/check"
          csrfToken={props.session.csrfToken}
          class="inline"
        >
          <button type="submit" class="secondary small">
            Contrôler maintenant
          </button>
        </ActionForm>
      }
    >
      <p class="panel-note hint">
        Chaque jour, l'admin compare la grille en service avec le dernier commit
        de models.dev. Une alerte seulement : rien ne change sans votre
        approbation, vos prix ne sont pas signalés, et la page officielle du
        fournisseur puis sa facture tranchent.
      </p>
      {check === null ? (
        <p class="empty">Aucun contrôle encore.</p>
      ) : check.outcome === "failed" ? (
        <p class="notice notice-warn">
          Contrôle impossible le {formatDateTime(check.checkedAt)} (
          {check.reason}) : la grille en service reste inchangée.
        </p>
      ) : check.activeVersion !== props.activeVersion ? (
        <p class="empty">
          Le dernier contrôle, le {formatDateTime(check.checkedAt)}, portait sur
          la version <code>{check.activeVersion}</code> : le prochain portera
          sur <code>{props.activeVersion}</code>, ou contrôlez maintenant.
        </p>
      ) : check.findings.length === 0 ? (
        <p class="empty">
          Aucun écart le {formatDateTime(check.checkedAt)}, version{" "}
          <code>{check.activeVersion}</code>, commit{" "}
          {check.commit !== null && <CommitLink commit={check.commit} />}.
        </p>
      ) : (
        <>
          <p class="panel-body">
            Le {formatDateTime(check.checkedAt)}, version{" "}
            <code>{check.activeVersion}</code>, commit{" "}
            {check.commit !== null && <CommitLink commit={check.commit} />} :
          </p>
          <table>
            <thead>
              <tr>
                <th>Modèle</th>
                <th>Prix</th>
                <th class="num">Grille</th>
                <th class="num">models.dev</th>
                <th>Quand</th>
              </tr>
            </thead>
            <tbody>
              {check.findings.map((finding, index) => {
                const previous = check.findings[index - 1];
                const first =
                  previous === undefined ||
                  previous.provider !== finding.provider ||
                  previous.model !== finding.model;
                return (
                  <tr class={first ? "group-start" : undefined}>
                    <td class="wrap">
                      {first && (
                        <ModelName
                          provider={finding.provider}
                          model={finding.model}
                          region={null}
                        />
                      )}
                    </td>
                    <td>{priceFieldLabel(finding.field)}</td>
                    <td class="num">
                      <MicroPrice micro={finding.active} />
                    </td>
                    <td class="num warn">
                      <MicroPrice micro={finding.catalog} />
                    </td>
                    <td>
                      {finding.kind === "upcoming" ? (
                        <span class="badge badge-info">
                          annoncé {FINDING_DATE(finding)}
                        </span>
                      ) : (
                        <span class="badge badge-warn">aujourd'hui</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </Panel>
  );
}

const DRAFT_STATUS: Record<PriceDraft["status"], [string, string]> = {
  draft: ["badge-warn", "à approuver"],
  approved: ["badge-ok", "approuvé"],
  discarded: ["badge-muted", "écarté"],
};

/** Imports an open draft again, so that it holds the operator's latest prices. */
function ReimportForm(props: { draft: PriceDraft; csrfToken: string }) {
  return (
    <ActionForm
      action={`/prices/drafts/${props.draft.id}/reimport`}
      csrfToken={props.csrfToken}
      class="inline-form"
    >
      <button type="submit" class="secondary small">
        Réimporter avec vos prix
      </button>
    </ActionForm>
  );
}

function DraftsPanel(props: {
  drafts: readonly PriceDraft[];
  activeVersion: string;
  /** Open drafts that lack the operator's latest prices. */
  lackingOwnPrices: ReadonlySet<number>;
  session: PageSession;
}) {
  return (
    <Panel title="Brouillons" id="drafts">
      {props.drafts.length === 0 ? (
        <p class="empty">Aucun brouillon.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>N°</th>
              <th>Créé le</th>
              <th>Depuis</th>
              <th>Contre</th>
              <th class="num">Modèles touchés</th>
              <th>État</th>
            </tr>
          </thead>
          <tbody>
            {props.drafts.slice(0, 20).map((draft) => {
              const [badge, label] = DRAFT_STATUS[draft.status];
              const stale =
                draft.status === "draft" &&
                draft.baseVersion !== props.activeVersion;
              return (
                <tr class={draft.status === "draft" ? undefined : "muted"}>
                  <td>
                    <a href={`/prices/drafts/${draft.id}`}>n° {draft.id}</a>
                  </td>
                  <td class="mono">{formatDateTime(draft.createdAt)}</td>
                  <td>
                    {draft.commit === null ? (
                      "vos prix seuls"
                    ) : (
                      <>
                        models.dev <CommitLink commit={draft.commit} />
                      </>
                    )}
                  </td>
                  <td>
                    <code>{draft.baseVersion}</code>
                  </td>
                  <td class="num">
                    {
                      draft.entries.filter(
                        (entry) => entry.status !== "unchanged",
                      ).length
                    }
                  </td>
                  <td>
                    <span class={`badge ${badge}`}>
                      {stale ? "périmé" : label}
                    </span>
                    {draft.approvedVersion !== null && (
                      <code> {draft.approvedVersion}</code>
                    )}
                    {!stale && props.lackingOwnPrices.has(draft.id) && (
                      <>
                        {" "}
                        <span class="badge badge-warn">
                          sans vos derniers prix
                        </span>{" "}
                        <ReimportForm
                          draft={draft}
                          csrfToken={props.session.csrfToken}
                        />
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <details class="disclosure" id="import" open={props.drafts.length === 0}>
        <summary>Importer un brouillon depuis models.dev</summary>
        <ActionForm
          action="/prices/import"
          csrfToken={props.session.csrfToken}
          class="inline panel-body"
        >
          <label>
            Commit (40 caractères)
            <input
              name="commit"
              maxlength={40}
              pattern="[0-9a-f]{40}"
              placeholder="vide : le dernier"
              class="mono"
            />
          </label>
          <label class="wide">
            Modèles en plus, un par ligne
            <textarea
              name="added"
              rows={2}
              maxlength={2000}
              placeholder="gemini/gemini-model-id@eu"
            />
          </label>
          <button type="submit">Importer un brouillon</button>
          <p class="hint">
            Le brouillon reprend les modèles de la grille en service, plus ceux
            ajoutés (<code>fournisseur/modèle@région</code>), au prix de
            models.dev pour leur région et à ce jour, puis vos prix par-dessus.
            Rien ne s'applique avant votre approbation.
          </p>
        </ActionForm>
        <ActionForm
          action="/prices/drafts"
          csrfToken={props.session.csrfToken}
          class="inline panel-body"
        >
          <button type="submit" class="secondary">
            Brouillon de mes prix seuls, sans lire models.dev
          </button>
        </ActionForm>
      </details>
    </Panel>
  );
}

function OwnPricesPanel(props: {
  ownPrices: readonly OwnPrice[];
  session: PageSession;
}) {
  return (
    <Panel
      title="Vos prix"
      id="own"
      meta={
        <a class="button secondary small" href="/prices/own">
          Fixer un prix
        </a>
      }
    >
      <p class="panel-note hint">
        Un prix que vous fixez gagne toujours : il remplace celui de models.dev
        à chaque import. Il entre dans la grille par un brouillon créé après
        lui, une fois approuvé ; un brouillon déjà ouvert ne le contient pas.
      </p>
      {props.ownPrices.length === 0 ? (
        <p class="empty">Aucun prix fixé par vous.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Modèle</th>
              <th>Prix</th>
              <th class="num">USD</th>
              <th>Source, relevé le</th>
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {props.ownPrices.map((own) => (
              <tr>
                <td class="wrap">
                  <ModelName
                    provider={own.provider}
                    model={own.model}
                    region={null}
                  />
                </td>
                <td>{priceFieldLabel(own.field)}</td>
                <td class="num">
                  <MicroPrice micro={own.microUsd} />
                </td>
                <td class="wrap">
                  <a
                    href={own.source}
                    rel="noreferrer noopener"
                    target="_blank"
                  >
                    {new URL(own.source).hostname}
                  </a>{" "}
                  <span class="mono dim">{formatDay(own.checkedOn)}</span>
                </td>
                <td class="wrap">{own.note}</td>
                <td class="actions">
                  <ActionForm
                    action={`/prices/own/${own.id}/remove`}
                    csrfToken={props.session.csrfToken}
                    confirm="Retirer ce prix ? Le prochain import reprendra celui de models.dev."
                  >
                    <button type="submit" class="danger small">
                      Retirer
                    </button>
                  </ActionForm>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

export function PricesView(props: {
  session: PageSession;
  priceList: PriceList;
  ownPrices: readonly OwnPrice[];
  drafts: readonly PriceDraft[];
  /** Open drafts that lack the operator's latest prices. */
  lackingOwnPrices: ReadonlySet<number>;
  check: DriftCheck | null;
  notice: Notice | null;
}) {
  return (
    <Page
      title="Grille de prix"
      screen="prices"
      session={props.session}
      notice={props.notice}
      actions={
        <a class="button small" href="#import">
          Importer
        </a>
      }
    >
      <ActiveListPanel
        priceList={props.priceList}
        ownPrices={props.ownPrices}
      />
      <CheckPanel
        check={props.check}
        activeVersion={props.priceList.version}
        session={props.session}
      />
      <DraftsPanel
        drafts={props.drafts}
        activeVersion={props.priceList.version}
        lackingOwnPrices={props.lackingOwnPrices}
        session={props.session}
      />
      <OwnPricesPanel ownPrices={props.ownPrices} session={props.session} />
    </Page>
  );
}

const KIND_BADGES: Record<FieldChange["kind"], [string, string]> = {
  added: ["badge-info", "nouveau"],
  changed: ["badge-warn", "modifié"],
  missing: ["badge-muted", "absent du catalogue"],
  same: ["badge-muted", "="],
};

const ENTRY_STATUS: Record<DraftEntry["status"], [string, string]> = {
  new: ["badge-info", "nouveau"],
  changed: ["badge-warn", "modifié"],
  unchanged: ["badge-muted", "inchangé"],
};

/** The change in percent, `+10 %`, when both prices are known. */
function Gap(props: { change: FieldChange }) {
  const { active, proposed } = props.change;
  if (active === null || proposed === null || active === 0) return null;
  const percent = ((proposed - active) / active) * 100;
  if (percent === 0) return null;
  return (
    <span class={Math.abs(percent) >= 5 ? "warn" : "dim"}>
      {percent > 0 ? "+" : ""}
      {percent.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} %
    </span>
  );
}

function DraftEntryRows(props: { entry: DraftEntry; open: boolean }) {
  const { entry } = props;
  const shown = entry.fields.filter((change) => change.kind !== "same");
  const [badge, label] = ENTRY_STATUS[entry.status];
  const draftPrice = (field: string) =>
    entry.fields.find((change) => change.field === field);
  return (
    <>
      <tr class={entry.status === "unchanged" ? "muted entry" : "entry"}>
        <td class="wrap" colspan={6}>
          <ModelName
            provider={entry.provider}
            model={entry.model}
            region={entry.region}
          />{" "}
          <span class={`badge ${badge}`}>{label}</span>
          {entry.catalog === "absent" && (
            <span class="badge badge-muted">hors catalogue</span>
          )}
          {entry.incomplete && (
            <>
              <span class="badge badge-error">incomplet</span>{" "}
              <span class="error">
                laissé hors de la grille : il manque {entry.missing.join(", ")}
              </span>
            </>
          )}
          {shown.length < entry.fields.length && (
            <span class="dim">
              {" "}
              {formatCountOf(
                entry.fields.length - shown.length,
                "prix inchangé",
                "prix inchangés",
              )}
            </span>
          )}
        </td>
        <td class="actions">
          {props.open && (
            <a
              class="button secondary small"
              href={ownPriceHref(entry.provider, entry.model)}
            >
              Fixer ce prix moi-même
            </a>
          )}
        </td>
      </tr>
      {shown.map((change) => {
        const [kindBadge, kindLabel] = KIND_BADGES[change.kind];
        return (
          <tr class={`field field-${change.kind}`}>
            <td class="indent">{priceFieldLabel(change.field)}</td>
            <td>
              <span class={`badge ${kindBadge}`}>{kindLabel}</span>
            </td>
            <td class="num">
              <MicroPrice micro={change.active} />
            </td>
            <td class="num">
              <MicroPrice micro={change.catalog} />
            </td>
            <td class="num">
              {change.own !== null && (
                <span class="badge badge-ok">votre prix</span>
              )}{" "}
              <MicroPrice micro={change.own} />
            </td>
            <td class="num strong">
              <MicroPrice micro={change.proposed} /> <Gap change={change} />
            </td>
            <td class="actions">
              {props.open && change.own === null && (
                <a
                  href={ownPriceHref(entry.provider, entry.model, change.field)}
                >
                  fixer
                </a>
              )}
            </td>
          </tr>
        );
      })}
      {entry.upcoming.map((change) => (
        <tr class="field">
          <td class="indent" colspan={7}>
            <span class="badge badge-info">
              annoncé à partir du {formatDay(change.effectiveOn)}
            </span>{" "}
            {Object.entries(change.fields)
              .map(
                ([field, micro]) =>
                  `${priceFieldLabel(field)} ${formatPrice(micro / 1_000_000)}`,
              )
              .join(", ")}
            {draftPrice("input") !== undefined && (
              <span class="dim">
                {" "}
                (le brouillon garde le prix d'aujourd'hui)
              </span>
            )}
          </td>
        </tr>
      ))}
      {entry.notes.map((note) => (
        <tr class="field">
          <td class="indent dim" colspan={7}>
            {note}
          </td>
        </tr>
      ))}
    </>
  );
}

export function DraftView(props: {
  session: PageSession;
  draft: PriceDraft;
  activeVersion: string;
  /** The operator's prices changed since the draft was made. */
  lacksOwnPrices: boolean;
  notice: Notice | null;
}) {
  const { draft } = props;
  const open = draft.status === "draft";
  const stale = open && draft.baseVersion !== props.activeVersion;
  const changes = draft.entries.filter((e) => e.status !== "unchanged").length;
  const toConfirm = draft.list.models.filter((m) => m.toConfirm).length;
  const [badge, label] = DRAFT_STATUS[draft.status];
  return (
    <Page
      title={`Brouillon n° ${draft.id}`}
      screen="prices"
      crumbs={[{ href: "/prices", label: "Grille de prix" }]}
      session={props.session}
      notice={props.notice}
    >
      <Panel
        title="Différences avec la grille en service"
        meta={
          <span>
            <span class={`badge ${badge}`}>{stale ? "périmé" : label}</span>{" "}
            contre <code>{draft.baseVersion}</code>,{" "}
            {draft.commit === null ? (
              "vos prix seuls"
            ) : (
              <>
                models.dev <CommitLink commit={draft.commit} />
              </>
            )}
            , créé le {formatDateTime(draft.createdAt)}
          </span>
        }
      >
        <p class="panel-note hint">
          {formatCountOf(changes, "modèle touché", "modèles touchés")} sur{" "}
          {draft.entries.length} ; {toConfirm} prix à confirmer dans la grille
          proposée. Un prix repris de models.dev reste « à confirmer » tant que
          vous ne l'avez pas vérifié sur la page officielle et fixé vous-même.
          Prix en USD par million de tokens, ou par page.
        </p>
        <table class="diff">
          <thead>
            <tr>
              <th>Prix</th>
              <th>Changement</th>
              <th class="num">En service</th>
              <th class="num">models.dev</th>
              <th class="num">Vos prix</th>
              <th class="num">Proposé</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {draft.entries.map((entry) => (
              <DraftEntryRows entry={entry} open={open} />
            ))}
          </tbody>
        </table>
        {open && (
          <div class="panel-body">
            {stale && (
              <p class="notice notice-warn">
                La grille en service est passée à{" "}
                <code>{props.activeVersion}</code> depuis ce brouillon :
                importez-en un nouveau.
              </p>
            )}
            {!stale && props.lacksOwnPrices && (
              <div class="notice notice-warn">
                Ce brouillon ne contient pas vos derniers prix : vous en avez
                fixé, changé ou retiré depuis sa création. Approuvé tel quel, il
                ne les appliquerait pas.{" "}
                <ReimportForm
                  draft={draft}
                  csrfToken={props.session.csrfToken}
                />
              </div>
            )}
            <div class="actions-row">
              {!stale && (
                <ActionForm
                  action={`/prices/drafts/${draft.id}/approve`}
                  csrfToken={props.session.csrfToken}
                  needsRecentCheck
                  confirm="Approuver ce brouillon ? Il devient une nouvelle version de la grille, active tout de suite sur la passerelle."
                >
                  <button type="submit" disabled={changes === 0}>
                    Approuver
                  </button>
                </ActionForm>
              )}
              <ActionForm
                action={`/prices/drafts/${draft.id}/discard`}
                csrfToken={props.session.csrfToken}
              >
                <button type="submit" class="secondary">
                  Écarter
                </button>
              </ActionForm>
              {!stale && (
                <span class="hint">
                  {changes === 0
                    ? "Rien à approuver : le brouillon ne change rien."
                    : "Vérification par passkey de moins de 15 minutes ; la nouvelle version part à la passerelle et au journal."}
                </span>
              )}
            </div>
          </div>
        )}
      </Panel>
    </Page>
  );
}

/** What the « Fixer un prix » form holds, as typed. */
export type OwnPriceForm = {
  readonly provider: string;
  readonly model: string;
  /** USD as typed, per field of the base price (`input`, `page`, `batch.output`…). */
  readonly prices: Readonly<Record<string, string>>;
  readonly aboveInputTokens: string;
  /** USD as typed, per token field of the tier. */
  readonly tier: Readonly<Record<string, string>>;
  readonly source: string;
  readonly checkedOn: string;
  readonly note: string;
  /** The field the operator came to fix: it takes the focus. */
  readonly focus: string;
};

/** The fields of a price the form offers, and their labels. */
export const OWN_PRICE_FIELDS: readonly [string, string][] = [
  ["input", "Entrée"],
  ["cachedInput", "Entrée en cache"],
  ["cacheWrite", "Écriture en cache"],
  ["output", "Sortie (raisonnement compris)"],
  ["page", "Par page (OCR)"],
  ["batch.input", "Entrée (batch)"],
  ["batch.output", "Sortie (batch)"],
];

/** The token fields of a tier. */
export const OWN_TIER_FIELDS: readonly [string, string][] = [
  ["input", "Entrée"],
  ["cachedInput", "Entrée en cache"],
  ["cacheWrite", "Écriture en cache"],
  ["output", "Sortie"],
];

function PriceInput(props: {
  name: string;
  label: string;
  value: string;
  focus: boolean;
}) {
  return (
    <label>
      {props.label}
      <input
        name={props.name}
        inputmode="decimal"
        maxlength={20}
        placeholder="vide : inchangé"
        value={props.value}
        autofocus={props.focus}
      />
    </label>
  );
}

export function OwnPriceView(props: {
  session: PageSession;
  form: OwnPriceForm;
  error: string | null;
}) {
  const { form } = props;
  const tierFocus = /^tiers\.\d+\.(\w+)$/.exec(form.focus)?.[1];
  return (
    <Page
      title="Fixer un prix moi-même"
      screen="prices"
      crumbs={[{ href: "/prices", label: "Grille de prix" }]}
      session={props.session}
      notice={
        props.error === null ? null : { kind: "error", text: props.error }
      }
    >
      <Panel title="Vos prix">
        <p class="panel-note hint">
          Relevés sur la page officielle du fournisseur, en USD par million de
          tokens, ou par page. Remplissez les prix que vous fixez, laissez les
          autres vides : chacun gagne sur models.dev à chaque import, et
          remplace votre prix précédent du même champ. Ils n'entrent dans la
          grille que par un brouillon créé après eux, une fois approuvé.
        </p>
        <ActionForm
          action="/prices/own"
          csrfToken={props.session.csrfToken}
          class="inline panel-body"
        >
          <label>
            Fournisseur
            <select name="provider">
              {(Object.keys(PROVIDER_LABELS) as Provider[]).map((provider) => (
                <option value={provider} selected={form.provider === provider}>
                  {PROVIDER_LABELS[provider]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Modèle
            <input
              name="model"
              required
              maxlength={128}
              value={form.model}
              class="mono"
            />
          </label>
          <fieldset class="wide price-fields">
            <legend>Prix de base (USD)</legend>
            {OWN_PRICE_FIELDS.map(([field, label]) => (
              <PriceInput
                name={`price.${field}`}
                label={label}
                value={form.prices[field] ?? ""}
                focus={form.focus === field}
              />
            ))}
          </fieldset>
          <fieldset class="wide price-fields">
            <legend>Palier : prix au-delà d'une taille d'entrée (USD)</legend>
            <label>
              Au-delà de (tokens d'entrée)
              <input
                name="aboveInputTokens"
                inputmode="numeric"
                maxlength={10}
                placeholder="vide : aucun palier"
                value={form.aboveInputTokens}
              />
            </label>
            {OWN_TIER_FIELDS.map(([field, label]) => (
              <PriceInput
                name={`tier.${field}`}
                label={label}
                value={form.tier[field] ?? ""}
                focus={tierFocus === field}
              />
            ))}
          </fieldset>
          <label class="wide">
            Page officielle (https)
            <input
              name="source"
              type="url"
              required
              maxlength={500}
              placeholder="https://"
              value={form.source}
            />
          </label>
          <label>
            Relevé le
            <input
              name="checkedOn"
              type="date"
              required
              value={form.checkedOn}
            />
          </label>
          <label class="wide">
            Note
            <input name="note" maxlength={200} value={form.note} />
          </label>
          <button type="submit">Fixer ces prix</button>
        </ActionForm>
      </Panel>
    </Page>
  );
}
