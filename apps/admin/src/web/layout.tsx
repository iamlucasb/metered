/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";

/** The screens of the signed-in admin, in the order of the menu. */
const SCREENS = [
  { key: "overview", href: "/", label: "Vue d'ensemble" },
  { key: "clients", href: "/clients", label: "Clients" },
  { key: "usage", href: "/usage", label: "Consommation" },
  { key: "keys", href: "/keys", label: "Clés d'app" },
  { key: "prices", href: "/prices", label: "Grille de prix" },
  { key: "settings", href: "/settings", label: "Réglages" },
  { key: "audit", href: "/audit", label: "Journal" },
  { key: "security", href: "/security", label: "Sécurité" },
] as const;

export type ScreenKey = (typeof SCREENS)[number]["key"];

/** What every signed-in page needs from the session. */
export type PageSession = {
  readonly csrfToken: string;
  /** The passkey check is younger than 15 minutes. */
  readonly recent: boolean;
};

export type Notice = {
  readonly kind: "info" | "success" | "error";
  readonly text: string;
};

function Head(props: { title: string; csrfToken?: string | undefined }) {
  return (
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="referrer" content="same-origin" />
      {props.csrfToken !== undefined && (
        <meta name="csrf-token" content={props.csrfToken} />
      )}
      <title>{`${props.title} · metered`}</title>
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

/** A page of the signed-in admin: the menu, the title, the content. */
export function Page(props: {
  title: string;
  screen: ScreenKey | null;
  session: PageSession;
  notice?: Notice | null | undefined;
  children?: Child;
}) {
  return (
    <html lang="fr">
      <Head title={props.title} csrfToken={props.session.csrfToken} />
      <body data-recent={props.session.recent ? "yes" : "no"}>
        <header class="top">
          <a class="brand" href="/">
            metered <span>admin</span>
          </a>
          <nav>
            {SCREENS.map((screen) => (
              <a
                href={screen.href}
                aria-current={screen.key === props.screen ? "page" : undefined}
              >
                {screen.label}
              </a>
            ))}
          </nav>
          <form method="post" action="/sign-out" class="sign-out">
            <input type="hidden" name="csrf" value={props.session.csrfToken} />
            <button type="submit" class="link">
              Se déconnecter
            </button>
          </form>
        </header>
        <main>
          <h1>{props.title}</h1>
          <NoticeBox notice={props.notice} />
          {props.children}
        </main>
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
        <main class="narrow">
          <p class="brand">
            metered <span>admin</span>
          </p>
          <h1>{props.title}</h1>
          {props.children}
        </main>
      </body>
    </html>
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
