/** @jsxImportSource hono/jsx */
import { createHash } from "node:crypto";
import type { Child } from "hono/jsx";
import { formatCount, formatCreditsOf } from "./format";

/**
 * The screens of the signed-in admin, in the order of the sidebar;
 * `go`: the letter that follows `g` to open the screen from the keyboard;
 * `settings`: a tab of « Réglages », out of the sidebar.
 */
export const SCREENS = [
  { key: "overview", href: "/", label: "Vue d'ensemble", go: "o" },
  { key: "usage", href: "/usage", label: "Consommation", go: "u" },
  { key: "clients", href: "/clients", label: "Clients", go: "c" },
  { key: "keys", href: "/keys", label: "Apps", go: "k" },
  { key: "settings", href: "/settings", label: "Réglages", go: "r" },
  {
    key: "prices",
    href: "/prices",
    label: "Grille de prix",
    go: "p",
    settings: true,
  },
  {
    key: "security",
    href: "/security",
    label: "Sécurité",
    go: "s",
    settings: true,
  },
  { key: "audit", href: "/audit", label: "Journal", go: "j", settings: true },
] as const;

export type ScreenKey = (typeof SCREENS)[number]["key"];

/** The tabs of « Réglages »: its own screen first. */
const SETTINGS_TABS = SCREENS.filter(
  (screen) => screen.key === "settings" || "settings" in screen,
);

/** A tab of « Réglages » lights « Réglages » in the sidebar. */
function sidebarScreen(screen: ScreenKey | null): ScreenKey | null {
  return SETTINGS_TABS.some((tab) => tab.key === screen) ? "settings" : screen;
}

/** The tabs of « Réglages », above the content of each. */
function SettingsTabs(props: { current: ScreenKey }) {
  return (
    <nav class="tabs page-tabs" aria-label="Onglets des réglages">
      {SETTINGS_TABS.map((tab) => (
        <a
          href={tab.href}
          aria-current={tab.key === props.current ? "page" : undefined}
        >
          {tab.key === "settings" ? "Général" : tab.label}
        </a>
      ))}
    </nav>
  );
}

/** Where a client's balance stands, as the sidebar and the lists show it. */
export type BalanceState = "ok" | "low" | "spent" | "inactive";

/** A client's state: spent at zero or below, low under its alert threshold. */
export function balanceStateOf(
  client: {
    readonly active: boolean;
    readonly lowBalanceThresholdHundredths: number;
  },
  balanceHundredths: number,
): BalanceState {
  if (!client.active) return "inactive";
  if (balanceHundredths <= 0) return "spent";
  if (balanceHundredths < client.lowBalanceThresholdHundredths) return "low";
  return "ok";
}

/** A client as the sidebar lists it, with its balance. */
export type SidebarClient = {
  readonly id: number;
  readonly name: string;
  readonly balanceHundredths: number;
  readonly state: BalanceState;
};

/** What every signed-in page needs: the session, and the sidebar's clients. */
export type PageSession = {
  readonly csrfToken: string;
  /** The passkey check is younger than 15 minutes. */
  readonly recent: boolean;
  /** What the last check was: a passkey, or a recovery code at sign-in. */
  readonly verifiedWith: "passkey" | "recovery_code";
  readonly clients: readonly SidebarClient[];
};

export type Notice = {
  readonly kind: "info" | "success" | "error";
  readonly text: string;
};

/**
 * The only inline script: it sets the theme the operator chose (kept in
 * localStorage by `admin.js`) before the page paints, so it never flashes
 * the other one. The CSP allows it by its hash, {@link THEME_SCRIPT_HASH}.
 */
export const THEME_SCRIPT =
  'try{var t=localStorage.getItem("metered-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}';

/** The CSP source that allows {@link THEME_SCRIPT}, and nothing else inline. */
export const THEME_SCRIPT_HASH = `'sha256-${createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`;

function Head(props: { title: string; csrfToken?: string | undefined }) {
  return (
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="referrer" content="same-origin" />
      <meta name="color-scheme" content="light dark" />
      {props.csrfToken !== undefined && (
        <meta name="csrf-token" content={props.csrfToken} />
      )}
      <title>{`${props.title} · metered`}</title>
      <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      <link rel="stylesheet" href="/static/admin.css" />
      <script src="/static/admin.js" defer />
    </head>
  );
}

export function NoticeBox(props: { notice: Notice | null | undefined }) {
  if (props.notice === null || props.notice === undefined) return null;
  return (
    <p class={`notice notice-${props.notice.kind}`} role="status">
      {props.notice.text}
    </p>
  );
}

const STATE_LABELS: Record<BalanceState, string> = {
  ok: "solde suffisant",
  low: "sous le seuil",
  spent: "épuisé",
  inactive: "inactif",
};

const STATE_BADGES: Record<BalanceState, string> = {
  ok: "badge-ok",
  low: "badge-warn",
  spent: "badge-error",
  inactive: "badge-muted",
};

/** A balance state as a chip: `ok`, `sous le seuil`, `épuisé`, `inactif`. */
export function StateBadge(props: { state: BalanceState }) {
  return (
    <span class={`badge ${STATE_BADGES[props.state]}`}>
      {props.state === "ok" ? "ok" : STATE_LABELS[props.state]}
    </span>
  );
}

/** A coloured dot for a balance state, its meaning in words for readers. */
export function StateDot(props: { state: BalanceState }) {
  return (
    <span
      class={`dot dot-${props.state}`}
      role="img"
      aria-label={STATE_LABELS[props.state]}
      title={STATE_LABELS[props.state]}
    />
  );
}

function Sidebar(props: {
  screen: ScreenKey | null;
  clientId: number | null;
  session: PageSession;
}) {
  return (
    <aside class="side">
      <div class="side-top">
        <a class="brand" href="/">
          <span class="brand-mark" aria-hidden="true">
            ▍
          </span>
          metered <span class="env">admin</span>
        </a>
        <button
          type="button"
          class="menu-toggle"
          aria-expanded="false"
          aria-controls="side-menu"
          data-menu-toggle
        >
          Menu
        </button>
      </div>
      <div class="side-menu" id="side-menu">
        <button type="button" class="search" data-palette-open>
          Rechercher… <kbd>⌘K</kbd>
        </button>
        <nav aria-label="Écrans">
          {SCREENS.filter((screen) => !("settings" in screen)).map((screen) => (
            <>
              <a
                href={screen.href}
                aria-current={
                  screen.key === sidebarScreen(props.screen) &&
                  props.clientId === null
                    ? "page"
                    : undefined
                }
              >
                {screen.label} <kbd>g {screen.go}</kbd>
              </a>
              {screen.key === "clients" &&
                props.session.clients.map((client) => (
                  <a
                    class="side-client"
                    href={`/clients/${client.id}`}
                    aria-current={
                      client.id === props.clientId ? "page" : undefined
                    }
                  >
                    <StateDot state={client.state} />
                    <span class="side-client-name">{client.name}</span>
                    <span
                      class={client.balanceHundredths < 0 ? "num neg" : "num"}
                      title={`Solde : ${formatCreditsOf(client.balanceHundredths)}`}
                    >
                      {formatCount(Math.round(client.balanceHundredths / 100))}
                    </span>
                  </a>
                ))}
              {screen.key === "clients" && props.session.clients.length > 0 && (
                <span class="side-legend">
                  à droite : le solde en crédits, arrondi
                </span>
              )}
            </>
          ))}
        </nav>
        <div class="side-foot">
          <fieldset class="theme">
            <legend class="visually-hidden">Thème</legend>
            <button type="button" data-theme-choice="auto" aria-pressed="true">
              Auto
            </button>
            <button
              type="button"
              data-theme-choice="light"
              aria-pressed="false"
            >
              Clair
            </button>
            <button type="button" data-theme-choice="dark" aria-pressed="false">
              Sombre
            </button>
          </fieldset>
          <p>
            {!props.session.recent ? (
              <span class="badge badge-muted">passkey à revérifier</span>
            ) : props.session.verifiedWith === "passkey" ? (
              <span class="badge badge-ok">passkey vérifiée</span>
            ) : (
              <span class="badge badge-warn">connecté par code de secours</span>
            )}
          </p>
          <div class="side-foot-links">
            <button type="button" class="link" data-help-open>
              Raccourcis <kbd>?</kbd>
            </button>
            <form method="post" action="/sign-out" class="sign-out">
              <input
                type="hidden"
                name="csrf"
                value={props.session.csrfToken}
              />
              <button type="submit" class="link">
                Se déconnecter
              </button>
            </form>
          </div>
        </div>
      </div>
    </aside>
  );
}

/** The command palette: filled by `admin.js` from `/palette?q=`. */
function Palette() {
  return (
    <div class="overlay" data-palette hidden>
      <div
        class="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Palette de commandes"
      >
        <input
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-label="Chercher un écran, un client, une app ou une copie"
          placeholder="Écran, client, app, référence de copie…"
          autocomplete="off"
          spellcheck={false}
          maxlength={64}
        />
        <div id="palette-list" role="listbox" aria-label="Résultats" />
        <p class="palette-foot">
          <kbd>↑</kbd> <kbd>↓</kbd> choisir, <kbd>↵</kbd> ouvrir, <kbd>esc</kbd>{" "}
          fermer
        </p>
      </div>
    </div>
  );
}

/** The keyboard shortcuts, opened with `?`. */
function ShortcutHelp() {
  return (
    <div class="overlay" data-help hidden>
      <div
        class="palette help"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
      >
        <h2 id="help-title">Raccourcis clavier</h2>
        <dl>
          <dt>
            <kbd>⌘</kbd> <kbd>K</kbd> ou <kbd>Ctrl</kbd> <kbd>K</kbd>
          </dt>
          <dd>Palette : écrans, clients, apps, copies</dd>
          {SCREENS.map((screen) => (
            <>
              <dt>
                <kbd>g</kbd> <kbd>{screen.go}</kbd>
              </dt>
              <dd>
                <a href={screen.href} data-go={screen.go}>
                  {screen.label}
                </a>
              </dd>
            </>
          ))}
          <dt>
            <kbd>?</kbd>
          </dt>
          <dd>Cette aide</dd>
          <dt>
            <kbd>esc</kbd>
          </dt>
          <dd>Fermer</dd>
        </dl>
      </div>
    </div>
  );
}

/** A link of the trail above the title. */
export type Crumb = { readonly href: string; readonly label: string };

/** A page of the signed-in admin: the sidebar, the bar, the content. */
export function Page(props: {
  title: string;
  screen: ScreenKey | null;
  session: PageSession;
  /** The pages above this one, after `metered`. */
  crumbs?: readonly Crumb[];
  /** On a client's pages: the client, lit in the sidebar. */
  clientId?: number;
  /** Month tabs, exports, tabs: the right of the bar. */
  actions?: Child;
  notice?: Notice | null | undefined;
  children?: Child;
}) {
  return (
    <html lang="fr">
      <Head title={props.title} csrfToken={props.session.csrfToken} />
      <body class="console" data-recent={props.session.recent ? "yes" : "no"}>
        <Sidebar
          screen={props.screen}
          clientId={props.clientId ?? null}
          session={props.session}
        />
        <div class="main">
          <header class="bar">
            <div class="path">
              <a href="/">metered</a>
              {(props.crumbs ?? []).map((crumb) => (
                <>
                  <span class="sep">/</span>
                  <a href={crumb.href}>{crumb.label}</a>
                </>
              ))}
              <span class="sep">/</span>
              <h1>{props.title}</h1>
            </div>
            {props.actions !== undefined && (
              <div class="bar-right">{props.actions}</div>
            )}
          </header>
          <main class="content">
            {props.screen !== null &&
              SETTINGS_TABS.some((tab) => tab.key === props.screen) && (
                <SettingsTabs current={props.screen} />
              )}
            <NoticeBox notice={props.notice} />
            {props.children}
          </main>
        </div>
        <Palette />
        <ShortcutHelp />
      </body>
    </html>
  );
}

/** A page outside a session: setup, sign-in. */
export function BarePage(props: {
  title: string;
  csrfToken?: string | undefined;
  children?: Child;
}) {
  return (
    <html lang="fr">
      <Head title={props.title} csrfToken={props.csrfToken} />
      <body class="bare">
        <main class="bare-box">
          <p class="brand">
            <span class="brand-mark" aria-hidden="true">
              ▍
            </span>
            metered <span class="env">admin</span>
          </p>
          <h1>{props.title}</h1>
          {props.children}
        </main>
      </body>
    </html>
  );
}

/** An id made of a title: lowercase letters, digits and dashes. */
function slugOf(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * An explanation behind a « ? »: a button that opens it as a popover,
 * without script, keyboard reachable; it closes with Esc or a click outside.
 */
export function Help(props: { id: string; children?: Child }) {
  const id = `help-${props.id}`;
  return (
    <>
      <button
        type="button"
        class="help-button"
        popovertarget={id}
        aria-label="Aide"
        title="Aide"
      >
        ?
      </button>
      <div id={id} popover="auto" class="help-tip" role="note">
        {props.children}
      </div>
    </>
  );
}

/**
 * A dialog, opened by a {@link DialogButton} of the same id without
 * script (the `popover` attribute); Esc, a click outside or « Fermer »
 * closes it.
 */
export function Dialog(props: { id: string; title: string; children?: Child }) {
  return (
    <div
      id={props.id}
      popover="auto"
      class="dialog"
      role="dialog"
      aria-labelledby={`${props.id}-title`}
    >
      <header>
        <h2 id={`${props.id}-title`}>{props.title}</h2>
        <button
          type="button"
          class="link"
          popovertarget={props.id}
          popovertargetaction="hide"
        >
          Fermer
        </button>
      </header>
      {props.children}
    </div>
  );
}

/** The button that opens a {@link Dialog}. */
export function DialogButton(props: {
  dialog: string;
  class?: string | undefined;
  children?: Child;
}) {
  return (
    <button type="button" class={props.class} popovertarget={props.dialog}>
      {props.children}
    </button>
  );
}

/** A framed block of a screen: a title, an optional aside, the content. */
export function Panel(props: {
  title: string;
  /** Right of the title: a count, a unit, a link, a small form. */
  meta?: Child;
  /** An explanation, behind a « ? » next to the title. */
  help?: Child;
  id?: string;
  class?: string;
  children?: Child;
}) {
  return (
    <section
      class={props.class === undefined ? "panel" : `panel ${props.class}`}
      id={props.id}
    >
      <header>
        <h2>{props.title}</h2>
        {props.help !== undefined && (
          <Help id={props.id ?? slugOf(props.title)}>{props.help}</Help>
        )}
        {props.meta !== undefined && <div class="panel-meta">{props.meta}</div>}
      </header>
      {props.children}
    </section>
  );
}

/** A form that changes something: posts its CSRF token. */
export function ActionForm(props: {
  action: string;
  csrfToken: string;
  /** Asks for a passkey check first when the last one is not recent. */
  needsRecentCheck?: boolean;
  confirm?: string;
  class?: string;
  children?: Child;
}) {
  return (
    <form
      method="post"
      action={props.action}
      class={props.class}
      data-needs-recent={props.needsRecentCheck ? "yes" : undefined}
      data-confirm={props.confirm}
    >
      <input type="hidden" name="csrf" value={props.csrfToken} />
      {props.children}
    </form>
  );
}
