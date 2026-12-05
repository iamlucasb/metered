/** @jsxImportSource hono/jsx */
import {
  type AppKeyListing,
  type AppSigningKeyListing,
  type NewAppKey,
  PROVIDER_OPERATIONS,
} from "@iamlucasb/metered-protocol";
import type { AuditEntry, ChainCheck } from "../audit-log";
import type { PasskeyListing } from "../auth";
import type { AppOverviewRow } from "../billing/readiness";
import { auditDetailLines } from "./audit-details";
import { formatCountOf, formatDateTime, formatUsdShort } from "./format";
import {
  ActionForm,
  Dialog,
  DialogButton,
  type Notice,
  Page,
  type PageSession,
  Panel,
} from "./layout";

function RecentCheckHint(props: { session: PageSession }) {
  return (
    <p class="hint">
      {!props.session.recent
        ? "Les opérations sensibles demandent d'abord une vérification par passkey."
        : props.session.verifiedWith === "passkey"
          ? "Votre dernière vérification par passkey a moins de 15 minutes : les opérations sensibles passent sans nouvelle demande."
          : "Vous êtes connecté par un code de secours depuis moins de 15 minutes : les opérations sensibles passent sans passkey jusque-là. Enregistrez une nouvelle passkey."}
    </p>
  );
}

/** The apps overview: every app, its client, keys, last call, readiness. */
function AppsPanel(props: {
  rows: readonly AppOverviewRow[];
  /** Apps with calls this month whose last call is not known. */
  callsThisMonth: ReadonlySet<string>;
}) {
  return (
    <Panel
      title="Apps"
      meta={<span>{formatCountOf(props.rows.length, "app", "apps")}</span>}
      help={
        <>
          Une app est prête quand elle est rattachée à un client et a une clé
          d'app et une clé de signature actives. Ses clés se gèrent dans
          l'onglet « Apps » de son client. Dernier appel : parmi les copies de
          ce mois et du précédent.
        </>
      }
    >
      {props.rows.length === 0 ? (
        <p class="empty">
          Aucune app : ajoutez-en une depuis l'onglet « Apps » d'un client.
        </p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>App</th>
              <th>Client</th>
              <th class="num">Clés d'app actives</th>
              <th class="num">Clés de signature actives</th>
              <th>Dernier appel</th>
              <th>État</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr>
                <td>
                  {row.client === null ? (
                    <code>{row.app}</code>
                  ) : (
                    <a href={`/clients/${row.client.id}/apps`}>
                      <code>{row.app}</code>
                    </a>
                  )}
                </td>
                <td>
                  {row.client === null ? (
                    <span class="dim">non rattachée</span>
                  ) : (
                    <a href={`/clients/${row.client.id}/apps`}>
                      {row.client.name}
                    </a>
                  )}
                </td>
                <td class="num">{row.activeAppKeys}</td>
                <td class="num">{row.activeSigningKeys}</td>
                <td class="mono">
                  {row.lastCallAt !== null ? (
                    formatDateTime(row.lastCallAt)
                  ) : props.callsThisMonth.has(row.app) ? (
                    "ce mois-ci"
                  ) : (
                    <span class="dim">—</span>
                  )}
                </td>
                <td>
                  {row.ready ? (
                    <span class="badge badge-ok">prête</span>
                  ) : (
                    <span class="badge badge-warn">pas prête</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

export function KeysView(props: {
  session: PageSession;
  /** A key just created, shown once. */
  newKey?: NewAppKey | null;
  apps: readonly AppOverviewRow[];
  callsThisMonth: ReadonlySet<string>;
  keys: readonly AppKeyListing[];
  signingKeys: readonly AppSigningKeyListing[];
  notice?: Notice | null | undefined;
}) {
  return (
    <Page
      title="Apps"
      screen="keys"
      session={props.session}
      notice={props.notice}
    >
      {props.newKey != null && (
        <NewKeyOnce
          created={props.newKey}
          limits={`/keys/${props.newKey.id}/limits`}
        />
      )}
      <AppsPanel rows={props.apps} callsThisMonth={props.callsThisMonth} />
      <Panel
        title="Toutes les clés d'app"
        meta={
          <>
            <span>
              {formatCountOf(
                props.keys.filter((k) => k.revokedAt === null).length,
                "active",
                "actives",
              )}
            </span>
            <DialogButton dialog="new-app-key" class="secondary small">
              Nouvelle clé d'app
            </DialogButton>
          </>
        }
        help={
          <>
            Une clé par app et par environnement. Pour une rotation : créez la
            nouvelle clé, passez l'app dessus, puis révoquez l'ancienne. Pour
            l'app d'un client, passez plutôt par l'onglet « Apps » du client.
          </>
        }
      >
        <Dialog id="new-app-key" title="Nouvelle clé d'app">
          <RecentCheckHint session={props.session} />
          <ActionForm
            action="/keys"
            csrfToken={props.session.csrfToken}
            needsRecentCheck
            class="stack"
          >
            <label>
              App
              <input
                name="app"
                required
                pattern="[a-z0-9][a-z0-9\-]{0,62}"
                placeholder="sample-app-preprod"
                spellcheck={false}
                autocomplete="off"
                title="Minuscules, chiffres et tirets"
              />
            </label>
            <button type="submit">Créer une clé</button>
          </ActionForm>
        </Dialog>
        {props.keys.length === 0 ? (
          <p class="empty">Aucune clé.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th class="num">N°</th>
                <th>App</th>
                <th>Créée le</th>
                <th>État</th>
                <th>Limites et dépense</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.keys.map((key) => (
                <tr
                  id={`key-${key.id}`}
                  class={key.revokedAt === null ? undefined : "muted"}
                >
                  <td class="num">{key.id}</td>
                  <td>
                    <code>{key.app}</code>
                  </td>
                  <td class="mono">{formatDateTime(key.createdAt)}</td>
                  <td>
                    {key.revokedAt === null ? (
                      <span class="badge badge-ok">active</span>
                    ) : (
                      `révoquée le ${formatDateTime(key.revokedAt)}`
                    )}
                  </td>
                  <td class="wrap">
                    <KeyLimitsSummary listing={key} />
                  </td>
                  <td class="actions">
                    {key.revokedAt === null && (
                      <a
                        class="button secondary small"
                        href={`/keys/${key.id}/limits`}
                      >
                        Limites
                      </a>
                    )}
                    {key.revokedAt === null && (
                      <ActionForm
                        action={`/keys/${key.id}/revoke`}
                        csrfToken={props.session.csrfToken}
                        needsRecentCheck
                        confirm={`Révoquer la clé n° ${key.id} de ${key.app} ? Les appels qui la présentent seront refusés aussitôt.`}
                      >
                        <button type="submit" class="danger small">
                          Révoquer
                        </button>
                      </ActionForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      <Panel
        title="Toutes les clés de signature"
        meta={
          <DialogButton dialog="new-signing-key" class="secondary small">
            Nouvelle clé de signature
          </DialogButton>
        }
        help={
          <>
            Une app signe ses rapports de consommation et ses lectures de solde
            avec sa propre clé Ed25519 ; la passerelle n'en garde que la moitié
            publique. Deux clés actives par app pendant une rotation.
          </>
        }
      >
        <Dialog id="new-signing-key" title="Nouvelle clé de signature">
          <RecentCheckHint session={props.session} />
          <ActionForm
            action="/keys/signing-keys"
            csrfToken={props.session.csrfToken}
            needsRecentCheck
            class="stack"
          >
            <label>
              App
              <input
                name="app"
                required
                pattern="[a-z0-9][a-z0-9\-]{0,62}"
                placeholder="sample-app-prod"
                spellcheck={false}
                autocomplete="off"
              />
            </label>
            <label>
              Clé publique (base64url)
              <textarea
                name="publicKey"
                required
                maxlength={120}
                rows={3}
                spellcheck={false}
                autocomplete="off"
              />
            </label>
            <button type="submit">Enregistrer la clé</button>
          </ActionForm>
        </Dialog>
        {props.signingKeys.length === 0 ? (
          <p class="empty">Aucune clé de signature.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th class="num">N°</th>
                <th>App</th>
                <th>Clé publique</th>
                <th>Ajoutée le</th>
                <th>État</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {props.signingKeys.map((key) => (
                <tr class={key.revokedAt === null ? undefined : "muted"}>
                  <td class="num">{key.id}</td>
                  <td>
                    <code>{key.app}</code>
                  </td>
                  <td>
                    <code class="hash" title={key.publicKey}>
                      …{key.publicKey.slice(-16)}
                    </code>
                  </td>
                  <td class="mono">{formatDateTime(key.createdAt)}</td>
                  <td>
                    {key.revokedAt === null ? (
                      <span class="badge badge-ok">active</span>
                    ) : (
                      `révoquée le ${formatDateTime(key.revokedAt)}`
                    )}
                  </td>
                  <td class="actions">
                    {key.revokedAt === null && (
                      <ActionForm
                        action={`/keys/signing-keys/${key.id}/revoke`}
                        csrfToken={props.session.csrfToken}
                        needsRecentCheck
                        confirm={`Révoquer la clé de signature n° ${key.id} de ${key.app} ? Ses requêtes signées seront refusées aussitôt.`}
                      >
                        <button type="submit" class="danger small">
                          Révoquer
                        </button>
                      </ActionForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </Page>
  );
}

/** The cap window a key's next call would pass, as the gateway counts it. */
export function capReached(listing: AppKeyListing): "24h" | "30d" | null {
  const { limits, spend } = listing;
  if (limits === null || spend === null) return null;
  const next = limits.reservedCostPerCallMicroUsd;
  if (spend.lastDayMicroUsd + next > limits.safetyCapPerDayMicroUsd) {
    return "24h";
  }
  if (spend.last30DaysMicroUsd + next > limits.safetyCapPer30DaysMicroUsd) {
    return "30d";
  }
  return null;
}

/** A spend in dollars, to the cent, without trailing zeros: `2,18`, `20`. */
export const spentUsd = (microUsd: number) =>
  formatUsdShort(Math.round(microUsd / 10_000) * 10_000);

/** A key's caps and spend, its reserved cost and what it may call. */
function KeyLimitsSummary(props: { listing: AppKeyListing }) {
  const { limits, spend } = props.listing;
  if (limits === null || spend === null) return <span class="dim">—</span>;
  const reached = capReached(props.listing);
  return (
    <>
      <span class="detail">
        24 h : {spentUsd(spend.lastDayMicroUsd)} USD sur{" "}
        {formatUsdShort(limits.safetyCapPerDayMicroUsd)} USD
      </span>
      <span class="detail">
        30 jours : {spentUsd(spend.last30DaysMicroUsd)} USD sur{" "}
        {formatUsdShort(limits.safetyCapPer30DaysMicroUsd)} USD
      </span>
      {reached !== null && (
        <span class="badge badge-error">plafond atteint : appels refusés</span>
      )}
      <div class="hint">
        réservé {formatUsdShort(limits.reservedCostPerCallMicroUsd)} USD par
        appel ;{" "}
        {limits.operations === null
          ? "toutes les opérations"
          : `opérations : ${limits.operations.join(", ") || "aucune"}`}{" "}
        ;{" "}
        {limits.models === null
          ? "tous les modèles de la grille"
          : `${limits.models.length} modèle${limits.models.length < 2 ? "" : "s"} autorisé${limits.models.length < 2 ? "" : "s"}`}
        {limits.allowUnpricedModels && ", modèles sans prix acceptés"}
      </div>
    </>
  );
}

/** What the limits form holds: as typed, so a refused form keeps it. */
export type KeyLimitsFields = {
  readonly safetyCapPerDay: string;
  readonly safetyCapPer30Days: string;
  readonly reservedCostPerCall: string;
  readonly operationsMode: "all" | "listed";
  readonly operations: readonly string[];
  readonly models: string;
  readonly allowUnpricedModels: boolean;
};

/** A key's limits form; `action`: where it posts. */
export function KeyLimitsPanel(props: {
  csrfToken: string;
  listing: AppKeyListing;
  fields: KeyLimitsFields;
  action: string;
}) {
  const { listing, fields } = props;
  return (
    <Panel
      title={`Limites de ${listing.app}`}
      help={
        <>
          Des garde-fous contre une boucle qui s'emballe ou une clé volée,
          jamais une limite de facturation : la passerelle refuse un appel (429)
          quand le coût de la clé sur la fenêtre, plus le coût réservé de chaque
          appel en cours et du nouveau, dépasserait le plafond. Un appel sans
          coût connu compte au coût réservé.
        </>
      }
    >
      <ActionForm
        action={props.action}
        csrfToken={props.csrfToken}
        needsRecentCheck
        class="inline panel-body"
      >
        <label>
          Plafond sur 24 h (USD)
          <input
            name="safetyCapPerDay"
            required
            inputmode="decimal"
            value={fields.safetyCapPerDay}
          />
        </label>
        <label>
          Plafond sur 30 jours (USD)
          <input
            name="safetyCapPer30Days"
            required
            inputmode="decimal"
            value={fields.safetyCapPer30Days}
          />
        </label>
        <label>
          Coût réservé par appel (USD)
          <input
            name="reservedCostPerCall"
            required
            inputmode="decimal"
            value={fields.reservedCostPerCall}
          />
        </label>
        <fieldset class="wide">
          <legend>Opérations autorisées</legend>
          <label class="checkbox">
            <input
              type="radio"
              name="operationsMode"
              value="all"
              checked={fields.operationsMode === "all"}
            />
            Toutes
          </label>
          <label class="checkbox">
            <input
              type="radio"
              name="operationsMode"
              value="listed"
              checked={fields.operationsMode === "listed"}
            />
            Seulement celles cochées :
          </label>
          {PROVIDER_OPERATIONS.map((operation) => (
            <label class="checkbox">
              <input
                type="checkbox"
                name="operation"
                value={operation}
                checked={fields.operations.includes(operation)}
              />
              <code>{operation}</code>
            </label>
          ))}
        </fieldset>
        <label class="wide">
          Modèles autorisés, un par ligne, sous la forme{" "}
          <code>fournisseur/modèle</code> (vide : tous les modèles de la grille
          de prix)
          <textarea name="models" rows={4} spellcheck={false}>
            {fields.models}
          </textarea>
        </label>
        <label class="checkbox wide">
          <input
            type="checkbox"
            name="allowUnpricedModels"
            value="yes"
            checked={fields.allowUnpricedModels}
          />
          Accepter les modèles absents de la grille de prix (un essai) : leurs
          appels comptent au coût réservé
        </label>
        <button type="submit">Enregistrer les limites</button>
      </ActionForm>
    </Panel>
  );
}

export function KeyLimitsView(props: {
  session: PageSession;
  listing: AppKeyListing;
  fields: KeyLimitsFields;
  errors: readonly string[];
}) {
  const { listing } = props;
  return (
    <Page
      title={`Limites de la clé n° ${listing.id}`}
      screen="keys"
      crumbs={[{ href: "/keys", label: "Apps" }]}
      session={props.session}
      notice={keyLimitsNotice(props.errors)}
    >
      <RecentCheckHint session={props.session} />
      <KeyLimitsPanel
        csrfToken={props.session.csrfToken}
        listing={listing}
        fields={props.fields}
        action={`/keys/${listing.id}/limits`}
      />
    </Page>
  );
}

/** Why the limits form was refused, as a notice. */
export function keyLimitsNotice(errors: readonly string[]): Notice | null {
  return errors.length === 0 ? null : { kind: "error", text: errors.join(" ") };
}

/**
 * A new app key, shown once: copy it now, then its next steps. `limits`:
 * where its limits are set; `signingKeys`: where the app's signing key is
 * added, when the key was made from its client's page.
 */
export function NewKeyOnce(props: {
  created: NewAppKey;
  limits: string;
  signingKeys?: string;
}) {
  return (
    <section class="once" aria-labelledby="new-key-title">
      <p id="new-key-title">
        <strong>
          Clé n° {props.created.id} de {props.created.app} : copiez-la
          maintenant, elle ne sera plus affichée.
        </strong>{" "}
        La passerelle n'en garde qu'une empreinte.
      </p>
      <p class="secret">
        <code id="new-key">{props.created.key}</code>
        <button
          type="button"
          class="secondary"
          data-action="copy"
          data-target="new-key"
        >
          Copier
        </button>
      </p>
      <ul>
        <li>
          <a href={props.limits}>Réglez ses limites</a> si celles par défaut ne
          conviennent pas : plafonds de dépense, opérations et modèles.
        </li>
        {props.signingKeys === undefined ? (
          <li>
            <a href="/clients">Rattachez l'app à un client</a> : sans client,
            ses copies ne sont pas débitées.
          </li>
        ) : (
          <li>
            <a href={props.signingKeys}>Ajoutez la clé de signature de l'app</a>{" "}
            si elle n'en a pas : sans elle, ses copies ne sont pas signalées.
          </li>
        )}
      </ul>
    </section>
  );
}

const ACTION_LABELS: Record<string, string> = {
  "setup.token_issued": "Jeton de mise en service émis",
  "setup.completed": "Mise en service",
  "setup.failed": "Mise en service refusée",
  "sign_in.succeeded": "Connexion",
  "sign_in.failed": "Connexion refusée",
  "sign_in.recovery_code_used": "Connexion par code de secours",
  "sign_in.recovery_code_refused": "Code de secours refusé",
  "auth.rate_limited": "Trop de tentatives",
  "reauth.succeeded": "Vérification par passkey",
  "reauth.failed": "Vérification par passkey refusée",
  sign_out: "Déconnexion",
  "passkey.added": "Passkey ajoutée",
  "passkey.add_failed": "Ajout de passkey refusé",
  "passkey.removed": "Passkey retirée",
  "recovery_codes.regenerated": "Codes de secours renouvelés",
  "app_key.created": "Clé d'app créée",
  "app_key.revoked": "Clé d'app révoquée",
  "app_key.limits_set": "Limites d'une clé d'app réglées",
  "attention.acknowledged": "Point « À traiter » marqué vu",
  "usage.exported": "Export mensuel",
  "app_signing_key.added": "Clé de signature d'app ajoutée",
  "app_signing_key.revoked": "Clé de signature d'app révoquée",
  "client.created": "Client créé",
  "client.updated": "Client modifié",
  "client.app_attached": "App rattachée à un client",
  "client.app_detached": "App détachée d'un client",
  "client.price_set": "Nouveau tarif client",
  "exchange_rate.set": "Nouveau taux USD → EUR",
  "exchange_rate.mode_set": "Mode du taux USD → EUR réglé",
  "client_states.restarted":
    "Versions des clients reprises au-dessus de la passerelle",
  "invoice.recorded": "Facture enregistrée (crédits accordés)",
  "invoice.paid": "Facture marquée payée",
  "invoice.cancelled": "Facture annulée par avoir",
  "credit_note.recorded": "Avoir enregistré (crédits retirés)",
  "ledger.adjusted": "Ajustement de solde",
  "ledger.refunded": "Débit d'une copie remboursé",
  "ledger.known_cost_accepted": "Copies au coût incomplet acceptées",
  "ledger.debited": "Copie débitée",
  "reminder.sent": "Relance envoyée",
  "reminder.withdrawn": "Relance retirée (facture payée ou annulée)",
  "mail.test_sent": "Mail de test envoyé",
  "settings.operator_name_set": "Nom de l'opérateur réglé",
  "statement.exported": "Export d'un relevé client",
  "price_list.drafted": "Brouillon de grille de prix créé",
  "price_list.approved": "Grille de prix approuvée (nouvelle version active)",
  "price_list.draft_discarded": "Brouillon de grille de prix écarté",
  "own_price.set": "Prix fixé par l'opérateur",
  "own_price.removed": "Prix de l'opérateur retiré",
};

const ACTOR_LABELS: Record<string, string> = {
  operator: "opérateur",
  console: "console du serveur",
  anonymous: "inconnu",
  system: "admin (automatique)",
};

export function AuditView(props: {
  session: PageSession;
  entries: readonly AuditEntry[];
  chain: ChainCheck;
  head: { readonly seq: number; readonly hash: string } | null;
}) {
  const oldest = props.entries.at(-1);
  const clientName = (id: number) =>
    props.session.clients.find((client) => client.id === id)?.name ?? null;
  return (
    <Page title="Journal" screen="audit" session={props.session}>
      {props.chain.ok ? (
        <p class="notice notice-success">
          Chaîne intacte : {props.chain.entries} entrées vérifiées.
          {props.head !== null && (
            <>
              {" "}
              Tête : n° {props.head.seq}, empreinte{" "}
              <code class="hash">{props.head.hash}</code>{" "}
              <button
                type="button"
                class="link small"
                data-action="copy"
                data-copy={props.head.hash}
              >
                Copier
              </button>
            </>
          )}
        </p>
      ) : (
        <p class="notice notice-error">
          Chaîne rompue à l'entrée n° {props.chain.brokenAt} : le journal a été
          modifié en dehors de l'admin.
        </p>
      )}
      <Panel
        title="Entrées"
        meta={<span>les plus récentes d'abord</span>}
        help={
          <>
            Chaque action de l'admin est inscrite ici, liée à la précédente par
            son empreinte SHA-256 ; aucune entrée ne se modifie ni ne s'efface.
            Notez la tête de temps en temps hors du serveur : une fin de journal
            tronquée ne se voit qu'ainsi.
          </>
        }
      >
        <table>
          <thead>
            <tr>
              <th class="num">N°</th>
              <th>Date</th>
              <th>Acteur</th>
              <th>Action</th>
              <th>Détails</th>
              <th>Empreinte</th>
            </tr>
          </thead>
          <tbody>
            {props.entries.map((entry) => (
              <tr>
                <td class="num">{entry.seq}</td>
                <td class="mono">{formatDateTime(entry.at)}</td>
                <td>{ACTOR_LABELS[entry.actor] ?? entry.actor}</td>
                <td>{ACTION_LABELS[entry.action] ?? entry.action}</td>
                <td class="wrap">
                  {auditDetailLines(entry.details, clientName).map((line) => (
                    <span class="detail">
                      {line.label} : <strong>{line.value}</strong>
                    </span>
                  ))}
                </td>
                <td class="hash-cell">
                  <code class="hash" title={entry.hash}>
                    {entry.hash.slice(0, 12)}…
                  </code>{" "}
                  <button
                    type="button"
                    class="link small"
                    data-action="copy"
                    data-copy={entry.hash}
                    title="Copier l'empreinte entière"
                  >
                    Copier
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {oldest !== undefined && oldest.seq > 1 && (
          <p class="panel-foot">
            <a href={`/audit?before=${oldest.seq}`}>Entrées plus anciennes</a>
          </p>
        )}
      </Panel>
    </Page>
  );
}

export function SecurityView(props: {
  session: PageSession;
  passkeys: readonly PasskeyListing[];
  recoveryCodesLeft: number;
  notice?: Notice | null | undefined;
}) {
  return (
    <Page
      title="Sécurité"
      screen="security"
      session={props.session}
      notice={props.notice}
    >
      <RecentCheckHint session={props.session} />
      <Panel
        title="Passkeys"
        meta={<span>{props.passkeys.length}</span>}
        help={
          <>
            Gardez deux passkeys chez deux fournisseurs (par exemple Bitwarden
            et le trousseau Apple) : la perte de l'un ne vous bloque pas.
          </>
        }
      >
        <table>
          <thead>
            <tr>
              <th>Nom</th>
              <th>Ajoutée le</th>
              <th>Dernier usage</th>
              <th>Synchronisée</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {props.passkeys.map((passkey) => (
              <tr>
                <td>{passkey.name}</td>
                <td class="mono">{formatDateTime(passkey.createdAt)}</td>
                <td>
                  {passkey.lastUsedAt === null
                    ? "jamais"
                    : formatDateTime(passkey.lastUsedAt)}
                </td>
                <td>{passkey.backedUp ? "oui" : "non"}</td>
                <td class="actions">
                  {props.passkeys.length > 1 && (
                    <ActionForm
                      action={`/security/passkeys/${passkey.id}/remove`}
                      csrfToken={props.session.csrfToken}
                      needsRecentCheck
                      confirm={`Retirer la passkey « ${passkey.name} » ? Les autres sessions seront fermées.`}
                    >
                      <button type="submit" class="danger small">
                        Retirer
                      </button>
                    </ActionForm>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form data-action="add-passkey" class="inline panel-body">
          <label>
            Nom de la nouvelle passkey
            <input
              name="name"
              required
              maxlength={64}
              placeholder="Téléphone"
            />
          </label>
          <button type="submit">Ajouter une passkey</button>
          <p class="notice notice-error" data-role="error" hidden />
        </form>
      </Panel>

      <Panel title="Codes de secours">
        <p class="panel-note">
          {formatCountOf(
            props.recoveryCodesLeft,
            "code inutilisé",
            "codes inutilisés",
          )}{" "}
          sur 10.
          {props.recoveryCodesLeft < 4 && " Pensez à en générer de nouveaux."}
        </p>
        <ActionForm
          action="/security/recovery-codes"
          csrfToken={props.session.csrfToken}
          needsRecentCheck
          confirm="Remplacer tous les codes de secours ? Les anciens ne vaudront plus rien."
          class="panel-body"
        >
          <button type="submit" class="secondary">
            Générer de nouveaux codes
          </button>
        </ActionForm>
      </Panel>
    </Page>
  );
}
