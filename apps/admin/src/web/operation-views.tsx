/** @jsxImportSource hono/jsx */
import type {
  AppKeyListing,
  AppSigningKeyListing,
  ModelPrice,
  NewAppKey,
  PriceList,
} from "@metered/protocol";
import type { AuditEntry, ChainCheck } from "../audit-log";
import type { PasskeyListing } from "../auth";
import { formatDateTime, formatPrice } from "./format";
import {
  ActionForm,
  type Notice,
  Page,
  type PageSession,
  Panel,
} from "./layout";
import { PROVIDER_LABELS } from "./usage-totals";

function RecentCheckHint(props: { session: PageSession }) {
  return (
    <p class="hint">
      {props.session.recent
        ? "Votre dernière vérification par passkey a moins de 15 minutes : les opérations sensibles passent sans nouvelle demande."
        : "Les opérations sensibles demandent d'abord une vérification par passkey."}
    </p>
  );
}

export function KeysView(props: {
  session: PageSession;
  keys: readonly AppKeyListing[];
  signingKeys: readonly AppSigningKeyListing[];
  notice?: Notice | null | undefined;
}) {
  return (
    <Page
      title="Clés d'app"
      screen="keys"
      session={props.session}
      notice={props.notice}
    >
      <RecentCheckHint session={props.session} />
      <Panel
        title="Clés d'app"
        meta={
          <span>
            {props.keys.filter((k) => k.revokedAt === null).length} active(s)
          </span>
        }
      >
        <p class="panel-note hint">
          Une clé par app et par environnement. Pour une rotation : créez la
          nouvelle clé, passez l'app dessus, puis révoquez l'ancienne.
        </p>
        <ActionForm
          action="/keys"
          csrfToken={props.session.csrfToken}
          needsRecentCheck
          class="inline panel-body"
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
                  <td class="actions">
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
      <Panel title="Clés de signature des apps">
        <p class="panel-note hint">
          Une app signe ses rapports de consommation et ses lectures de solde
          avec sa propre clé Ed25519 ; la passerelle n'en garde que la moitié
          publique, collée ici. Deux clés actives par app pendant une rotation.
        </p>
        <ActionForm
          action="/keys/signing-keys"
          csrfToken={props.session.csrfToken}
          needsRecentCheck
          class="inline panel-body"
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
          <label class="wide">
            Clé publique (base64url)
            <input
              name="publicKey"
              required
              maxlength={120}
              spellcheck={false}
              autocomplete="off"
            />
          </label>
          <button type="submit">Enregistrer la clé</button>
        </ActionForm>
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

export function NewKeyView(props: {
  session: PageSession;
  created: NewAppKey;
}) {
  return (
    <Page
      title="Nouvelle clé d'app"
      screen="keys"
      session={props.session}
      notice={{
        kind: "success",
        text: `Clé n° ${props.created.id} créée pour ${props.created.app}.`,
      }}
    >
      <div class="once">
        <p>
          <strong>Copiez-la maintenant : elle ne sera plus affichée.</strong> La
          passerelle n'en garde qu'une empreinte.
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
        <p>
          <a class="button" href="/keys">
            J'ai copié la clé
          </a>
        </p>
      </div>
    </Page>
  );
}

function PriceCells(props: { price: ModelPrice }) {
  const tokens = props.price.perMillionTokens;
  if (tokens === undefined) {
    return (
      <>
        <td class="num" colspan={4} />
        <td class="num">{formatPrice(props.price.perUnit?.price ?? 0)}</td>
      </>
    );
  }
  return (
    <>
      <td class="num">{formatPrice(tokens.input)}</td>
      <td class="num">
        {tokens.cachedInput === undefined
          ? "="
          : formatPrice(tokens.cachedInput)}
      </td>
      <td class="num">
        {tokens.cacheWrite === undefined ? "=" : formatPrice(tokens.cacheWrite)}
      </td>
      <td class="num">{formatPrice(tokens.output)}</td>
      <td class="num">
        {props.price.perUnit === undefined
          ? ""
          : formatPrice(props.price.perUnit.price)}
      </td>
    </>
  );
}

export function PricesView(props: {
  session: PageSession;
  priceList: PriceList;
}) {
  const toConfirm = props.priceList.models.filter((m) => m.toConfirm).length;
  return (
    <Page title="Grille de prix" screen="prices" session={props.session}>
      <Panel
        title="Grille en service"
        meta={
          <span>
            {props.priceList.version}, {props.priceList.currency},{" "}
            {props.priceList.models.length} modèles
            {toConfirm > 0 && `, dont ${toConfirm} à confirmer`}
          </span>
        }
      >
        <p class="panel-note hint">
          Lecture seule : la grille se modifie dans le fichier de l'opérateur (
          <code>PRICE_LIST_PATH</code>), sous une nouvelle version, puis la
          passerelle redémarre. Prix en USD par million de tokens, ou par page ;
          « = » : au prix de l'entrée.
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
              <th>Source, relevé le</th>
            </tr>
          </thead>
          <tbody>
            {props.priceList.models.map((price) => (
              <tr>
                <td class="wrap">
                  <span class="dim">{PROVIDER_LABELS[price.provider]}</span>{" "}
                  <code>{price.model}</code>
                  {price.toConfirm && (
                    <span class="badge badge-warn">à confirmer</span>
                  )}
                  {(price.aliases ?? []).map((alias) => (
                    <div class="alias">
                      <code>{alias}</code>
                    </div>
                  ))}
                </td>
                <PriceCells price={price} />
                <td class="wrap">
                  <a
                    href={price.source}
                    rel="noreferrer noopener"
                    target="_blank"
                  >
                    {new URL(price.source).hostname}
                  </a>{" "}
                  <span class="mono dim">{price.checkedOn}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </Page>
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
  "usage.exported": "Export mensuel",
  "app_signing_key.added": "Clé de signature d'app ajoutée",
  "app_signing_key.revoked": "Clé de signature d'app révoquée",
  "client.created": "Client créé",
  "client.updated": "Client modifié",
  "client.app_attached": "App rattachée à un client",
  "client.app_detached": "App détachée d'un client",
  "client.price_set": "Nouveau tarif client",
  "exchange_rate.set": "Nouveau taux USD → EUR",
  "invoice.recorded": "Facture enregistrée (crédits accordés)",
  "invoice.paid": "Facture marquée payée",
  "credit_note.recorded": "Avoir enregistré (crédits retirés)",
  "ledger.adjusted": "Ajustement de solde",
  "ledger.refunded": "Débit d'une copie remboursé",
  "ledger.known_cost_accepted": "Copies au coût incomplet acceptées",
  "ledger.debited": "Copie débitée",
  "reminder.sent": "Relance envoyée",
  "mail.test_sent": "Mail de test envoyé",
  "statement.exported": "Export d'un relevé client",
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
  return (
    <Page title="Journal" screen="audit" session={props.session}>
      {props.chain.ok ? (
        <p class="notice notice-success">
          Chaîne intacte : {props.chain.entries} entrées vérifiées.
          {props.head !== null && (
            <>
              {" "}
              Tête : n° {props.head.seq}, empreinte{" "}
              <code class="hash">{props.head.hash}</code>
            </>
          )}
        </p>
      ) : (
        <p class="notice notice-error">
          Chaîne rompue à l'entrée n° {props.chain.brokenAt} : le journal a été
          modifié en dehors de l'admin.
        </p>
      )}
      <Panel title="Entrées" meta={<span>les plus récentes d'abord</span>}>
        <p class="panel-note hint">
          Chaque action de l'admin est inscrite ici, liée à la précédente par
          son empreinte SHA-256 ; aucune entrée ne se modifie ni ne s'efface.
          Notez la tête de temps en temps hors du serveur : une fin de journal
          tronquée ne se voit qu'ainsi.
        </p>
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
                  {Object.entries(entry.details).map(([name, value]) => (
                    <span class="detail">
                      {name} = <code>{String(value)}</code>
                    </span>
                  ))}
                </td>
                <td>
                  <code class="hash" title={entry.hash}>
                    {entry.hash.slice(0, 12)}
                  </code>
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
      <Panel title="Passkeys" meta={<span>{props.passkeys.length}</span>}>
        <p class="panel-note hint">
          Gardez deux passkeys chez deux fournisseurs (par exemple Bitwarden et
          le trousseau Apple) : la perte de l'un ne vous bloque pas.
        </p>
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
          {props.recoveryCodesLeft} code(s) inutilisé(s) sur 10.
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
