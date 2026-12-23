/** @jsxImportSource hono/jsx */

import type { ExchangeRate } from "../billing/clients";
import type {
  ExchangeRateFeedStatus,
  RateCheck,
} from "../billing/exchange-rate-feed";
import type { WaitingDebits } from "../billing/ledger";
import type { ClientStanding } from "../billing/readiness";
import {
  displayTimeZoneName,
  formatCountOf,
  formatCredits,
  formatDateTime,
  formatDay,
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
// two decimals; every change needs a recent passkey check, which the
// passkey prompt asks for when it happens.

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

const WAITING_REASONS: Record<WaitingDebits["reason"], string> = {
  no_client: "app sans client",
  no_pricing: "pas de tarif ou de taux à leur date",
  unknown_cost: "des appels n'ont pas de coût connu",
};

export function WaitingNotice(props: {
  waiting: readonly WaitingDebits[];
  /** On a client's page: the form to debit the known cost. */
  acceptKnownCost?: { readonly action: string; readonly csrfToken: string };
}) {
  if (props.waiting.length === 0) return null;
  const unknownCost = props.waiting.some((w) => w.reason === "unknown_cost");
  return (
    <div class="notice notice-warn" role="status">
      <strong>Copies pas encore débitées.</strong>
      <ul>
        {props.waiting.map((w) => (
          <li>
            <code>{w.app}</code> : {formatCountOf(w.copies, "copie", "copies")},{" "}
            {WAITING_REASONS[w.reason]}.
          </li>
        ))}
      </ul>
      {unknownCost && props.acceptKnownCost !== undefined && (
        <ActionForm
          action={props.acceptKnownCost.action}
          csrfToken={props.acceptKnownCost.csrfToken}
          needsRecentCheck
          confirm="Débiter ces copies à leur coût connu ? Le coût des appels sans coût connu restera à votre charge."
          class="inline"
        >
          <button type="submit" class="secondary">
            Débiter au coût connu
          </button>
          <Help id="known-cost">
            Leur coût connu est déjà retiré du solde que la passerelle contrôle,
            pas du registre. Débitées au coût connu, le reste est à votre
            charge.
          </Help>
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
  waiting: readonly WaitingDebits[];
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
          Passerelle injoignable : l'état des apps manque.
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
            Actif : il peut appeler. En attente : la passerelle n'a pas encore
            confirmé. Pas prêt : il manque un réglage. Bloqué : solde sous le
            seuil de blocage.
          </>
        }
      >
        {props.rows.length === 0 ? (
          <p class="empty">Aucun client.</p>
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
          <button type="submit">Créer le client</button>
        </ActionForm>
      </Dialog>
    </Page>
  );
}

/** Where a rate version comes from, as « Réglages » names it. */
export function rateSourceLabel(rate: ExchangeRate): string {
  return rate.source === "ecb" && rate.rateDate !== null
    ? `BCE, taux du ${formatDay(rate.rateDate)}`
    : "manuel";
}

/** What the last read of the ECB's file gave. */
function rateCheckText(check: RateCheck, maxChangePercent: number): string {
  const read =
    check.microEurPerUsd === null || check.rateDate === null
      ? ""
      : `1 USD = ${formatRate(check.microEurPerUsd)} € le ${formatDay(check.rateDate)}`;
  switch (check.outcome) {
    case "updated":
      return `nouveau taux, ${read}.`;
    case "unchanged":
      return `taux inchangé, ${read}.`;
    case "implausible":
      return `${read} refusé : écart de plus de ${maxChangePercent} %. S'il est juste, fixez-le à la main.`;
    case "failed":
      return `échec (${check.reason ?? "inconnu"}), nouvel essai dans l'heure.`;
  }
}

/** The USD → EUR rate: in force, its source, its mode and its history. */
function ExchangeRatePanel(props: {
  session: PageSession;
  rates: readonly ExchangeRate[];
  feed: ExchangeRateFeedStatus;
}) {
  const { session, feed } = props;
  const [current, ...older] = props.rates;
  return (
    <Panel
      title="Taux USD → EUR"
      help={
        <>
          Convertit le coût des copies en euros. Automatique : le taux de la
          BCE, lu chaque jour. Manuel : votre taux. Un nouveau taux ne change
          pas les débits déjà faits.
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
          <strong>1 USD = {formatRate(current.microEurPerUsd)} €</strong> (
          {rateSourceLabel(current)}).
        </p>
      )}
      <p class="panel-note">
        Mode :{" "}
        <strong>{feed.mode === "auto" ? "automatique" : "manuel"}</strong>.
      </p>
      {feed.mode === "auto" && feed.lastCheck !== null && (
        <p class="panel-note">
          Lecture BCE du {formatDateTime(feed.lastCheck.checkedAt)} :{" "}
          {rateCheckText(feed.lastCheck, feed.maxChangePercent)}
        </p>
      )}
      {feed.mode === "auto" && feed.stale !== null && (
        <p class="notice notice-warn">
          Aucun taux BCE accepté depuis le {formatDateTime(feed.stale.since)}.
        </p>
      )}
      {older.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Depuis le</th>
              <th class="num">1 USD en €</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {older.map((rate) => (
              <tr class="muted">
                <td class="mono">{formatDateTime(rate.fromAt)}</td>
                <td class="num">{formatRate(rate.microEurPerUsd)}</td>
                <td>{rateSourceLabel(rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ActionForm
        action="/settings/exchange-rate-mode"
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="inline panel-body"
      >
        <fieldset>
          <legend>Mode du taux</legend>
          <label class="checkbox">
            <input
              type="radio"
              name="mode"
              value="auto"
              checked={feed.mode === "auto"}
            />
            Automatique (BCE)
          </label>
          <label class="checkbox">
            <input
              type="radio"
              name="mode"
              value="manual"
              checked={feed.mode === "manual"}
            />
            Manuel
          </label>
        </fieldset>
        <button type="submit">Changer de mode</button>
      </ActionForm>
      <ActionForm
        action="/settings/exchange-rates"
        csrfToken={session.csrfToken}
        needsRecentCheck
        class="inline panel-body"
      >
        <label>
          Taux manuel (1 USD en €)
          <input name="rate" required inputmode="decimal" placeholder="0,90" />
        </label>
        <button type="submit">Nouveau taux</button>
      </ActionForm>
    </Panel>
  );
}

export function SettingsView(props: {
  session: PageSession;
  rates: readonly ExchangeRate[];
  rateFeed: ExchangeRateFeedStatus;
  mailer: string | null;
  operatorEmail: string | null;
  /** The name that signs the mails to clients; null when not set. */
  operatorName: string | null;
  /** Whether unpaid invoices are reminded (ADR 0041). */
  invoiceReminders: boolean;
  notice?: Notice | null;
}) {
  const { session } = props;
  return (
    <Page
      title="Réglages"
      screen="settings"
      session={session}
      notice={props.notice}
    >
      <div class="cols">
        <ExchangeRatePanel
          session={session}
          rates={props.rates}
          feed={props.rateFeed}
        />

        <Panel
          title="Opérateur"
          help={
            <>
              Signe les mails aux clients. Heures affichées en{" "}
              {displayTimeZoneName()} ; mois en UTC.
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

        <Panel
          title="Envoi des mails"
          help={<>Relances et alertes vont au client, en copie à vous.</>}
        >
          {props.mailer === null ? (
            <p class="notice notice-warn">
              Aucun serveur de mail : les relances attendent. Voir le runbook.
            </p>
          ) : (
            <>
              <p class="panel-note">
                <code>{props.mailer}</code>, copie à{" "}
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
          <ActionForm
            action="/settings/invoice-reminders"
            csrfToken={session.csrfToken}
            needsRecentCheck
            class="inline panel-body"
          >
            <fieldset>
              <legend>Relances des factures impayées</legend>
              <label class="checkbox">
                <input
                  type="radio"
                  name="invoiceReminders"
                  value="on"
                  checked={props.invoiceReminders}
                />
                À 30, 45 et 60 jours
              </label>
              <label class="checkbox">
                <input
                  type="radio"
                  name="invoiceReminders"
                  value="off"
                  checked={!props.invoiceReminders}
                />
                Désactivées
              </label>
            </fieldset>
            <button type="submit" class="secondary">
              Enregistrer
            </button>
          </ActionForm>
          <p class="panel-note hint">Les alertes de solde partent toujours.</p>
        </Panel>
      </div>
    </Page>
  );
}
