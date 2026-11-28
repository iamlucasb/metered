import type { Auth } from "./auth";

export type SetupCommandResult = { exitCode: 0 | 1; output: string };

/**
 * `admin:setup`: a one-time token to enrol the first passkey, shown once and
 * valid 30 minutes. Refused once the admin has an operator: a lost passkey
 * is replaced with a recovery code, from the admin itself.
 */
export function runSetupCommand(
  auth: Pick<Auth, "hasOperator" | "issueSetupToken">,
  origin: string,
): SetupCommandResult {
  if (auth.hasOperator()) {
    return {
      exitCode: 1,
      output:
        "The admin is already set up. Sign in with a passkey, or with a recovery code if you lost it.",
    };
  }
  const token = auth.issueSetupToken();
  return {
    exitCode: 0,
    output: [
      `Open ${origin}/setup and paste this setup token. It works once, for 30 minutes:`,
      token,
    ].join("\n"),
  };
}
