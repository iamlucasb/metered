import nodemailer from "nodemailer";

/** How the admin reaches its SMTP server, from the environment. */
export type MailSettings = {
  readonly host: string;
  readonly port: number;
  /** `tls`: TLS from the start (465); `starttls`: required upgrade (587); `none`: localhost only. */
  readonly security: "tls" | "starttls" | "none";
  readonly user: string | null;
  readonly password: string | null;
  /** The sender, such as `Billing <billing@operator.example>`. */
  readonly from: string;
  /** The operator's address: every reminder is copied to it. */
  readonly operatorEmail: string;
};

export type OutgoingMail = {
  readonly to: string;
  readonly cc?: string;
  readonly subject: string;
  readonly text: string;
};

/** Sends plain-text mails; a refusal or a network error throws a {@link MailError}. */
export type Mailer = {
  readonly operatorEmail: string;
  /** Where mails go out, in French: host, port, security and sender, never a password. */
  readonly description: string;
  send(mail: OutgoingMail): Promise<void>;
};

/** A mail not sent; `reason` is a code, never the server's words or the mail. */
export class MailError extends Error {
  constructor(readonly reason: string) {
    super(`mail not sent: ${reason}`);
    this.name = "MailError";
  }
}

const TIMEOUT_MS = 15_000;

/** How the connection is protected, as « Réglages » says it. */
const SECURITY_LABELS: Record<MailSettings["security"], string> = {
  tls: "TLS",
  starttls: "STARTTLS",
  none: "sans chiffrement",
};

export function createSmtpMailer(settings: MailSettings): Mailer {
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "tls",
    requireTLS: settings.security === "starttls",
    ignoreTLS: settings.security === "none",
    ...(settings.user !== null && {
      auth: { user: settings.user, pass: settings.password ?? "" },
    }),
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  return {
    operatorEmail: settings.operatorEmail,
    description: `${settings.host}:${settings.port}, ${SECURITY_LABELS[settings.security]}, expéditeur ${settings.from}`,
    async send(mail) {
      try {
        await transport.sendMail({
          from: settings.from,
          to: mail.to,
          ...(mail.cc !== undefined && { cc: mail.cc }),
          subject: mail.subject,
          text: mail.text,
        });
      } catch (error) {
        const code =
          typeof error === "object" && error !== null
            ? ((error as { code?: unknown; responseCode?: unknown })
                .responseCode ?? (error as { code?: unknown }).code)
            : undefined;
        throw new MailError(code === undefined ? "unknown" : String(code));
      }
    },
  };
}
