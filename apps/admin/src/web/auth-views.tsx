/** @jsxImportSource hono/jsx */
import {
  BarePage,
  Dialog,
  DialogButton,
  type Notice,
  NoticeBox,
  Page,
  type PageSession,
} from "./layout";

const RECOVERY_ADVICE =
  "Ces codes ne seront plus affichés. Chacun sert une fois, si vous perdez vos passkeys. Imprimez-les ou notez-les, et gardez-les hors ligne, ailleurs que dans le coffre qui garde votre passkey.";

/** First run: the setup token from the console enrols the first passkey. */
export function SetupView() {
  return (
    <BarePage title="Première mise en service">
      <form data-action="setup" class="card">
        <p>
          Collez le jeton de mise en service, valable 30 minutes et une seule
          fois, puis enregistrez votre passkey (Bitwarden, Touch ID ou une clé
          de sécurité).
        </p>
        <ul class="hint">
          <li>
            Sur le serveur, la commande{" "}
            <code>
              {
                "docker exec <conteneur de l'admin> bun apps/admin/src/setup-cli.ts"
              }
            </code>{" "}
            l'affiche.
          </li>
          <li>
            En démonstration, <code>bun run dev</code> l'affiche au démarrage.
          </li>
        </ul>
        <label>
          Jeton de mise en service
          <input
            name="setupToken"
            required
            autocomplete="off"
            spellcheck={false}
            pattern="[A-Za-z0-9_\-]{43}"
          />
        </label>
        <label>
          Nom de la passkey
          <input name="passkeyName" maxlength={64} value="Passkey principale" />
        </label>
        <button type="submit">Enregistrer la passkey</button>
        <p class="notice notice-error" data-role="error" hidden />
      </form>
      <section data-role="recovery-codes" hidden class="card">
        <h2>Vos codes de secours</h2>
        <p>{RECOVERY_ADVICE}</p>
        <ol class="codes" data-role="codes" />
        <p>
          <a class="button" href="/">
            J'ai noté mes codes, continuer
          </a>
        </p>
      </section>
    </BarePage>
  );
}

export function SignInView(props: { notice?: Notice | null }) {
  return (
    <BarePage title="Connexion">
      <NoticeBox notice={props.notice} />
      <div class="card">
        <p>Connectez-vous avec votre passkey.</p>
        <button type="button" data-action="sign-in">
          Se connecter avec une passkey
        </button>
        <p class="notice notice-error" data-role="error" hidden />
      </div>
      <p>
        <DialogButton dialog="recovery-code" class="link">
          Utiliser un code de secours
        </DialogButton>
      </p>
      <Dialog id="recovery-code" title="Se connecter avec un code de secours">
        <form method="post" action="/sign-in/recovery-code" class="stack">
          <label>
            Code de secours
            <input
              name="code"
              required
              autocomplete="off"
              spellcheck={false}
              placeholder="XXXX-XXXX-XXXX-XXXX"
            />
          </label>
          <p class="hint">
            Un code sert une seule fois et ferme toutes les autres sessions.
            Enregistrez ensuite une nouvelle passkey.
          </p>
          <button type="submit">Se connecter</button>
        </form>
      </Dialog>
    </BarePage>
  );
}

/** Asks for a passkey check before a sensitive operation, then goes on. */
export function ReauthView(props: { session: PageSession; next: string }) {
  return (
    <Page
      title="Confirmez votre identité"
      screen={null}
      session={props.session}
    >
      <div class="card">
        <p>
          Cette opération demande une vérification par passkey de moins de 15
          minutes.
        </p>
        <button type="button" data-action="reauth" data-next={props.next}>
          Confirmer avec ma passkey
        </button>
        <p class="notice notice-error" data-role="error" hidden />
      </div>
    </Page>
  );
}

export function RecoveryCodesView(props: {
  session: PageSession;
  codes: readonly string[];
}) {
  return (
    <Page
      title="Nouveaux codes de secours"
      screen="security"
      session={props.session}
      notice={{
        kind: "success",
        text: "Les anciens codes ne valent plus rien.",
      }}
    >
      <div class="card">
        <p>{RECOVERY_ADVICE}</p>
        <ol class="codes">
          {props.codes.map((code) => (
            <li>
              <code>{code}</code>
            </li>
          ))}
        </ol>
        <p>
          <a class="button" href="/security">
            J'ai noté mes codes
          </a>
        </p>
      </div>
    </Page>
  );
}
