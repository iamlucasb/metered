import { generateRequestSigningKeys } from "@iamlucasb/metered-protocol";

// `bun run admin:signing-key`: a new Ed25519 key pair for the admin's
// requests to the gateway's internal API (ADR 0015). The private key goes to
// the admin's environment only; the public key to the gateway's.

const { privateKey, publicKey } = generateRequestSigningKeys();
console.log(
  [
    "# The admin's environment (secret: keep it out of the repository):",
    `ADMIN_SIGNING_KEY=${privateKey}`,
    "# The gateway's environment (public):",
    `ADMIN_PUBLIC_KEY=${publicKey}`,
  ].join("\n"),
);
