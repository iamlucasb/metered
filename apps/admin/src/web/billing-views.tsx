/** @jsxImportSource hono/jsx */

import type { ExchangeRate } from "../billing/clients";
import type { WaitingReports } from "../billing/ledger";
import type { ClientStanding } from "../billing/readiness";
import {
  displayTimeZoneName,
  formatCountOf,
  formatCredits,
  formatDateTime,
  formatEuros,
  formatRate,
} from "./format";
import {
  ActionForm,
  Dialog,
  DialogButton,
  Help,
  type Notice,
  Page,
  type PageSession,
  Panel,
  StandingBadge,
} from "./layout";

// The screens of the clients and their credits (ADR 0018, ADR 0020), in
// French. Credits in hundredths, euros in micro-euros or cents, shown with
// two decimals; every change needs a recent passkey check.

export const RECENT_HINT =
  "Chaque modification demande une vérification par passkey de moins de 15 minutes et s'inscrit au journal.";

/** A change the operator confirms before it is made: its form, sent again. */
export type Confirmation = {
  readonly text: string;
  readonly action: string;
  /** The form's fields as sent. */
  readonly fields: Readonly<Record<string, string>>;
  /** The field sent as `yes` to confirm. */
  readonly confirmField: string;
};

/** Asks to confirm a change: the same form again, with the confirmation. */
export function ConfirmationPanel(props: {
  confirmation: Confirmation;
  csrfToken: string;
  back: string;
}) {
  const { confirmation } = props;
  return (
    <section class="notice notice-warn confirmation" role="alert">
      <p>
        <strong>À confirmer.</strong> {confirmation.text}
      </p>
      <ActionForm
        action={confirmation.action}
        csrfToken={props.csrfToken}
        needsRecentCheck
        class="inline"
      >
        {Object.entries(confirmation.fields)
          .filter(([name]) => name !== confirmation.confirmField)
          .map(([name, value]) => (
            <input type="hidden" name={name} value={value} />
          ))}
        <input type="hidden" name={confirmation.confirmField} value="yes" />
        <button type="submit">Confirmer</button>
        <a class="button secondary" href={props.back}>
          Annuler
        </a>
      </ActionForm>
    </section>
  );
}

/** A client with what the list shows of it. */
export type ClientRow = {
  readonly id: number;
  readonly name: string;
  readonly balanceHundredths: number;
  readonly standing: ClientStanding;
};

export function Credits(props: { hundredths: number; signed?: boolean }) {
  const text = formatCredits(props.hundredths);
  return (
    <span class={props.hundredths < 0 ? "negative" : undefined}>
      {props.signed && props.hundredths > 0 ? `+${text}` : text}
    </span>
  );
}

export function Euros(props: { microEur: number | null }) {
  if (props.microEur === null) {
    return <span title="Aucun taux USD → EUR en vigueur">—</span>;
  }
  return (
    <span class={props.microEur < 0 ? "negative" : undefined}>
      {formatEuros(props.microEur)}
    </span>
  );
}

const WAITING_REASONS: Record<WaitingReports["reason"], string> = {
  no_client: "l'app n'est rattachée à aucun client",
  no_pricing: "aucun tarif ou taux en vigueur à la date du rapport",
  unknown_cost:
    "certains de leurs appels n'ont pas de coût connu (modèle absent de la grille de prix, ou usage illisible)",
};

export function WaitingNotice(props: {
  waiting: readonly WaitingReports[];
  /** On a client's page: the form to debit the known cost. */
  acceptKnownCost?: { readonly action: string; readonly csrfToken: string };
}) {
  if (props.waiting.length === 0) return null;
  const unknownCost = props.waiting.some((w) => w.reason === "unknown_cost");
  return (
    <div class="notice notice-warn" role="status">
      <strong>Copies signalées et pas encore débitées.</strong>
      <ul>
        {props.waiting.map((w) => (
          <li>
            <code>{w.app}</code> : {formatCountOf(w.reports, "copie", "copies")}
            , car {WAITING_REASONS[w.reason]}.
          </li>
        ))}
      </ul>
      Elles seront débitées au tarif de leur date dès que c'est possible.
      {unknownCost && props.acceptKnownCost !== undefined && (
        <ActionForm
          action={props.acceptKnownCost.action}
          csrfToken={props.acceptKnownCost.csrfToken}
          needsRecentCheck
          confirm="Débiter ces copies à leur coût connu ? Le coût des appels sans coût connu restera à votre charge."
          class="inline"
        >
          <span class="hint">
            Coût incomplet : complétez la grille de prix pour les prochaines
            copies ; pour celles-ci, le coût des appels sans coût connu reste à
            votre charge si vous les débitez.
          </span>
          <button type="submit" class="secondary">
            Débiter au coût connu
          </button>
        </ActionForm>
      )}
    </div>
  );
}

/** The tariff and thresholds « Nouveau client » opens with, as typed. */
export type NewClientFields = {
  readonly creditPrice: string;
  readonly costMultiple: string;
  readonly lowBalanceThreshold: string;
  readonly blockingThreshold: string;
};

export function ClientsView(props: {
  session: PageSession;
  newClient: NewClientFields;
  /** The lowest blocking threshold allowed, in hundredths. */
  thresholdFloorHundredths: number;
  rows: readonly ClientRow[];
  waiting: readonly WaitingReports[];
  /** The gateway could not be read: the apps' keys are unknown. */
  gatewayMissing: boolean;
  notice?: Notice | null;
}) {
  return (
    <Page
      title="Clients"
      screen="clients"
      session={props.session}
      notice={props.notice}
      actions={<DialogButton dialog="new-client">Nouveau client</DialogButton>}
    >
      {props.gatewayMissing && (
        <p class="notice notice-error">
          La passerelle n'a pas pu être lue : l'état des apps de chaque client
          manque.
        </p>
      )}
      <WaitingNotice
        waiting={props.waiting.filter((w) => w.clientId === null)}
      />
      <Panel
        title="Clients"
        meta={
          <span>{formatCountOf(props.rows.length, "client", "clients")}</span>
        }
        help={
          <>
            Actif : le client peut appeler. En attente : la passerelle n'a pas
            encore confirmé sa dernière modification. Pas prêt : il lui manque
            un réglage (sa page dit lequel). Bloqué : son solde est sous son
            seuil de blocage, la passerelle refuse ses appels.
          </>
        }
      >
        {props.rows.length === 0 ? (
          <p class="empty">
            Aucun client : « Nouveau client » en crée un, puis sa page dit ce
            qui lui manque.
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Client</th>
                <th class="num">Solde (crédits)</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {props.rows.map((row) => (
                <tr class={row.standing === "inactive" ? "muted" : undefined}>
                  <td>
                    <a href={`/clients/${row.id}`}>{row.name}</a>
                  </td>
                  <td class="num">
                    <Credits hundredths={row.balanceHundredths} />
                  </td>
                  <td>
                    <StandingBadge standing={row.standing} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      <Dialog id="new-client" title="Nouveau client">
        <ActionForm
          action="/clients"
          csrfToken={props.session.csrfToken}
          needsRecentCheck
          class="stack"
        >
          <label>
            Nom
            <input name="name" required maxlength={120} autofocus />
          </label>
          <label>
            Mail de contact (relances, alertes)
            <input
              name="billingEmail"
              type="email"
              required
              maxlength={254}
              placeholder="facturation@client.example"
            />
          </label>
          <div class="pair">
            <label>
              Prix d'un crédit (€)
              <input
                name="creditPrice"
                required
                inputmode="decimal"
                value={props.newClient.creditPrice}
              />
            </label>
            <label>
              Multiple du coût réel
              <input
                name="costMultiple"
                required
                inputmode="decimal"
                value={props.newClient.costMultiple}
              />
            </label>
          </div>
          <div class="pair">
            <label>
              Seuil d'alerte (crédits)
              <input
                name="lowBalanceThreshold"
                required
                inputmode="decimal"
                value={props.newClient.lowBalanceThreshold}
              />
            </label>
            <label>
              Seuil de blocage (crédits, plancher :{" "}
              {formatCredits(props.thresholdFloorHundredths)})
              <input
                name="blockingThreshold"
                required
                inputmode="decimal"
                value={props.newClient.blockingThreshold}
              />
            </label>
          </div>
          <p class="hint">
            Sous le seuil d'alerte, le client et vous recevez un mail ; sous le
            seuil de blocage, ses appels sont refusés. Tout se change ensuite
            dans « Paramètres ».
          </p>
          <button type="submit">Créer le client</button>
        </ActionForm>
      </Dialog>
    </Page>
  );
}

export function SettingsView(props: {
  session: PageSession;
  rates: readonly ExchangeRate[];
  mailer: string | null;
  operatorEmail: string | null;
  /** The name that signs the mails to clients; null when not set. */
  operatorName: string | null;
  notice?: Notice | null;
}) {
  const { session } = props;
  const [current, ...older] = props.rates;
  return (
    <Page
      title="Réglages"
      screen="settings"
      session={session}
      notice={props.notice}
    >
      <p class="hint">
        {RECENT_HINT}{" "}
        <Help id="time-zone">
          Heures affichées dans le fuseau <code>{displayTimeZoneName()}</code> (
          <code>OPERATOR_TIME_ZONE</code>) ; les mois de consommation et des
          relevés restent des mois UTC.
        </Help>
      </p>
      <div class="cols">
        <Panel
          title="Taux USD → EUR"
          help={
            <>
              Les fournisseurs facturent en dollars ; le taux convertit le coût
              réel des copies en euros. Il est fixé à la main et s'applique aux
              copies signalées après lui ; les débits déjà faits gardent leur
              taux.
            </>
          }
        >
          {current === undefined ? (
            <p class="notice notice-warn">
              Aucun taux : aucune copie ne peut être débitée.
            </p>
          ) : (
            <p class="panel-note">
              En vigueur depuis le {formatDateTime(current.fromAt)} :{" "}
              <strong>1 USD = {formatRate(current.microEurPerUsd)} €</strong>.
            </p>
          )}
          {older.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Depuis le</th>
                  <th class="num">1 USD en €</th>
                </tr>
              </thead>
              <tbody>
                {older.map((rate) => (
                  <tr class="muted">
                    <td class="mono">{formatDateTime(rate.fromAt)}</td>
                    <td class="num">{formatRate(rate.microEurPerUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ActionForm
            action="/settings/exchange-rates"
            csrfToken={session.csrfToken}
            needsRecentCheck
            class="inline panel-body"
          >
            <label>
              1 USD en € (six décimales au plus)
              <input
                name="rate"
                required
                inputmode="decimal"
                placeholder="0,90"
              />
            </label>
            <button type="submit">Nouveau taux</button>
          </ActionForm>
        </Panel>

        <Panel
          title="Opérateur"
          help={
            <>
              Votre nom ou celui de votre structure signe les relances et les
              alertes envoyées aux clients, après « Cordialement, ».
            </>
          }
        >
          {props.operatorName === null && (
            <p class="notice notice-warn">
              Aucun nom : les mails aux clients finissent sans signature.
            </p>
          )}
          <ActionForm
            action="/settings/operator"
            csrfToken={session.csrfToken}
            needsRecentCheck
            class="inline panel-body"
          >
            <label class="wide">
              Nom qui signe les mails
              <input
                name="operatorName"
                maxlength={120}
                value={props.operatorName ?? ""}
                placeholder="Exemple Conseil"
              />
            </label>
            <button type="submit">Enregistrer</button>
          </ActionForm>
        </Panel>

        <Panel title="Envoi des mails">
          {props.mailer === null ? (
            <p class="notice notice-warn">
              Aucun serveur SMTP : les relances attendent dans la file. Réglez{" "}
              <code>SMTP_HOST</code>, <code>MAIL_FROM</code> et{" "}
              <code>OPERATOR_EMAIL</code> dans l'environnement de l'admin, puis
              redémarrez-le.
            </p>
          ) : (
            <>
              <p class="panel-note">
                Serveur : <code>{props.mailer}</code>. Chaque relance part au
                mail de facturation du client, en copie à{" "}
                <code>{props.operatorEmail}</code>.
              </p>
              <ActionForm
                action="/settings/test-mail"
                csrfToken={session.csrfToken}
                needsRecentCheck
                class="panel-body"
              >
                <button type="submit" class="secondary">
                  Envoyer un mail de test
                </button>
              </ActionForm>
            </>
          )}
        </Panel>
      </div>
    </Page>
  );
}
