/** @jsxImportSource hono/jsx */
import type {
  CopyUsageList,
  MonthUsage,
  PriceList,
  Provider,
  UsageMonth,
} from "@metered/protocol";
import {
  formatCount,
  formatDateTime,
  formatUsd,
  formatUsdExact,
  monthLabel,
} from "./format";
import { Page, type PageSession } from "./layout";
import { PROVIDER_LABELS, totalOf, totalsBy } from "./usage-totals";

function Usd(props: { microUsd: number }) {
  return (
    <span title={`${formatUsdExact(props.microUsd)} USD`}>
      {formatUsd(props.microUsd)}
    </span>
  );
}

/** A count that needs a look when it is not zero. */
function Flagged(props: { value: number }) {
  return (
    <span class={props.value > 0 ? "flag" : undefined}>
      {formatCount(props.value)}
    </span>
  );
}

export function MonthPicker(props: {
  action: string;
  month: string;
  months: readonly string[];
}) {
  const months = props.months.includes(props.month)
    ? props.months
    : [props.month, ...props.months];
  return (
    <form method="get" action={props.action} class="inline">
      <label>
        Mois
        <select name="month" data-autosubmit="yes">
          {months.map((month) => (
            <option value={month} selected={month === props.month}>
              {monthLabel(month)}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" class="secondary">
        Afficher
      </button>
    </form>
  );
}

export function Stat(props: { label: string; value: string; flag?: boolean }) {
  return (
    <div class={props.flag ? "stat stat-flag" : "stat"}>
      <span class="stat-label">{props.label}</span>
      <span class="stat-value">{props.value}</span>
    </div>
  );
}

export function OverviewView(props: {
  session: PageSession;
  month: string;
  months: readonly string[];
  usage: MonthUsage;
  priceList: PriceList;
}) {
  const total = totalOf(props.usage.rows);
  const providers = totalsBy(props.usage.rows, (row) => row.provider);
  const toConfirm = props.priceList.models.filter((m) => m.toConfirm).length;
  return (
    <Page title="Vue d'ensemble" screen="overview" session={props.session}>
      <MonthPicker action="/" month={props.month} months={props.months} />
      <section class="stats">
        <Stat label="Appels" value={formatCount(total.calls)} />
        <Stat label="Coût (USD)" value={formatUsd(total.costMicroUsd)} />
        <Stat
          label="Appels sans prix"
          value={formatCount(total.callsWithoutPrice)}
          flag={total.callsWithoutPrice > 0}
        />
        <Stat
          label="Appels à usage inconnu"
          value={formatCount(total.callsWithUnknownUsage)}
          flag={total.callsWithUnknownUsage > 0}
        />
        <Stat
          label="Appels en échec"
          value={formatCount(total.failedCalls)}
          flag={total.failedCalls > 0}
        />
      </section>
      <h2>Coût par fournisseur, {monthLabel(props.month)}</h2>
      {providers.length === 0 ? (
        <p class="empty">Aucun appel ce mois-ci.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Fournisseur</th>
              <th class="num">Appels</th>
              <th class="num">Sans prix</th>
              <th class="num">En échec</th>
              <th class="num">Coût (USD)</th>
            </tr>
          </thead>
          <tbody>
            {providers.map(({ key, totals }) => (
              <tr>
                <td>{PROVIDER_LABELS[key]}</td>
                <td class="num">{formatCount(totals.calls)}</td>
                <td class="num">
                  <Flagged value={totals.callsWithoutPrice} />
                </td>
                <td class="num">
                  <Flagged value={totals.failedCalls} />
                </td>
                <td class="num">
                  <Usd microUsd={totals.costMicroUsd} />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th>Total</th>
              <td class="num">{formatCount(total.calls)}</td>
              <td class="num">{formatCount(total.callsWithoutPrice)}</td>
              <td class="num">{formatCount(total.failedCalls)}</td>
              <td class="num">
                <Usd microUsd={total.costMicroUsd} />
              </td>
            </tr>
          </tfoot>
        </table>
      )}
      <p class="hint">
        Grille de prix en service : <code>{props.priceList.version}</code>
        {toConfirm > 0 && `, dont ${toConfirm} prix à confirmer`}.{" "}
        {props.usage.priceListVersions.length > 0 &&
          `Versions utilisées ce mois-ci : ${props.usage.priceListVersions.join(", ")}.`}{" "}
        Un appel sans prix est compté sans coût : son modèle manque à la grille.
        Un appel à usage inconnu aussi : le fournisseur a pu le facturer, mais
        sa réponse ne disait pas son usage ou a été coupée avant la fin.
      </p>
      <p>
        <a href={`/usage?month=${props.month}`}>Détail de la consommation</a>
      </p>
    </Page>
  );
}

export function UsageView(props: {
  session: PageSession;
  month: string;
  months: readonly UsageMonth[];
  usage: MonthUsage;
  copies: CopyUsageList;
  ref: string | null;
  refError: boolean;
}) {
  const apps = totalsBy(props.usage.rows, (row) => row.app);
  const models = totalsBy(
    props.usage.rows,
    (row) => `${row.provider}\u0000${row.model ?? ""}`,
  );
  return (
    <Page title="Consommation" screen="usage" session={props.session}>
      <div class="toolbar">
        <MonthPicker
          action="/usage"
          month={props.month}
          months={props.months.map((m) => m.month)}
        />
        <a class="button secondary" href={`/usage/export?month=${props.month}`}>
          Exporter {monthLabel(props.month)} (TSV)
        </a>
      </div>

      <h2>Par app</h2>
      {apps.length === 0 ? (
        <p class="empty">Aucun appel ce mois-ci.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>App</th>
              <th class="num">Appels</th>
              <th class="num">Sans prix</th>
              <th class="num">En échec</th>
              <th class="num">Coût (USD)</th>
            </tr>
          </thead>
          <tbody>
            {apps.map(({ key, totals }) => (
              <tr>
                <td>
                  <code>{key}</code>
                </td>
                <td class="num">{formatCount(totals.calls)}</td>
                <td class="num">
                  <Flagged value={totals.callsWithoutPrice} />
                </td>
                <td class="num">
                  <Flagged value={totals.failedCalls} />
                </td>
                <td class="num">
                  <Usd microUsd={totals.costMicroUsd} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Par fournisseur et modèle</h2>
      {models.length === 0 ? (
        <p class="empty">Aucun appel ce mois-ci.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Fournisseur</th>
              <th>Modèle</th>
              <th class="num">Appels</th>
              <th class="num">Tokens en entrée</th>
              <th class="num">Tokens en sortie</th>
              <th class="num">Pages</th>
              <th class="num">Sans prix</th>
              <th class="num">En échec</th>
              <th class="num">Coût (USD)</th>
            </tr>
          </thead>
          <tbody>
            {models.map(({ key, totals }) => {
              const [provider, model] = key.split("\u0000");
              return (
                <tr>
                  <td>{PROVIDER_LABELS[provider as Provider]}</td>
                  <td>
                    <code>{model === "" ? "(inconnu)" : model}</code>
                  </td>
                  <td class="num">{formatCount(totals.calls)}</td>
                  <td class="num">{formatCount(totals.inputTokens)}</td>
                  <td class="num">{formatCount(totals.outputTokens)}</td>
                  <td class="num">{formatCount(totals.units)}</td>
                  <td class="num">
                    <Flagged value={totals.callsWithoutPrice} />
                  </td>
                  <td class="num">
                    <Flagged value={totals.failedCalls} />
                  </td>
                  <td class="num">
                    <Usd microUsd={totals.costMicroUsd} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <h2>Par mois</h2>
      {props.months.length === 0 ? (
        <p class="empty">Aucun appel enregistré.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Mois</th>
              <th class="num">Appels</th>
              <th class="num">Sans prix</th>
              <th class="num">En échec</th>
              <th class="num">Coût (USD)</th>
            </tr>
          </thead>
          <tbody>
            {props.months.map((month) => (
              <tr
                aria-current={month.month === props.month ? "true" : undefined}
              >
                <td>
                  <a href={`/usage?month=${month.month}`}>
                    {monthLabel(month.month)}
                  </a>
                </td>
                <td class="num">{formatCount(month.calls)}</td>
                <td class="num">
                  <Flagged value={month.callsWithoutPrice} />
                </td>
                <td class="num">
                  <Flagged value={month.failedCalls} />
                </td>
                <td class="num">
                  <Usd microUsd={month.costMicroUsd} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2 id="copies">Par copie</h2>
      <form method="get" action="/usage#copies" class="inline">
        <input type="hidden" name="month" value={props.month} />
        <label>
          Référence de copie
          <input
            name="ref"
            value={props.ref ?? ""}
            placeholder="tout ou partie de la référence"
            spellcheck={false}
            autocomplete="off"
            maxlength={64}
          />
        </label>
        <button type="submit" class="secondary">
          Chercher
        </button>
        {props.ref !== null && (
          <a href={`/usage?month=${props.month}#copies`}>Effacer</a>
        )}
      </form>
      {props.refError ? (
        <p class="notice notice-error">
          Une référence ne contient que A-Z, a-z, 0-9, _ et -.
        </p>
      ) : (
        <p class="hint">
          {props.ref === null
            ? `Copies de ${monthLabel(props.month)}, la plus récente d'abord.`
            : "Recherche dans tous les mois."}{" "}
          Le coût additionne toutes les tentatives ; la référence{" "}
          <code>internal</code> regroupe les appels sans copie.
        </p>
      )}
      {props.copies.copies.length === 0 ? (
        <p class="empty">Aucune copie.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Référence</th>
              <th>App</th>
              <th class="num">Tentatives</th>
              <th class="num">Appels</th>
              <th class="num">En échec</th>
              <th class="num">Coût (USD)</th>
              <th>Dernier appel</th>
            </tr>
          </thead>
          <tbody>
            {props.copies.copies.map((copy) => (
              <tr>
                <td>
                  <code>{copy.copyRef}</code>
                </td>
                <td>
                  <code>{copy.app}</code>
                </td>
                <td class="num">{formatCount(copy.attempts)}</td>
                <td class="num">{formatCount(copy.calls)}</td>
                <td class="num">
                  <Flagged value={copy.failedCalls} />
                </td>
                <td class="num">
                  <Usd microUsd={copy.costMicroUsd} />
                </td>
                <td>{formatDateTime(copy.lastCallAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {props.copies.truncated && (
        <p class="hint">
          Liste limitée aux 200 copies les plus récentes : affinez la recherche.
        </p>
      )}
    </Page>
  );
}
