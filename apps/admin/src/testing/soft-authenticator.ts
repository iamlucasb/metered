import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";

// Test support: a passkey authenticator in software, as a browser and its
// authenticator would answer a WebAuthn ceremony (ES256 keys, "none"
// attestation). Each test can make it misbehave: skip user verification,
// answer for another origin, replay an old signature counter.

type CborValue = number | string | Uint8Array | Map<CborValue, CborValue>;

function cborHead(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 0x100) return [(major << 5) | 24, length];
  return [(major << 5) | 25, length >> 8, length & 0xff];
}

/** The little CBOR a WebAuthn response needs: integers, text, bytes, maps. */
function cbor(value: CborValue): Uint8Array {
  if (typeof value === "number") {
    return Uint8Array.from(
      value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value),
    );
  }
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    return Buffer.concat([Uint8Array.from(cborHead(3, bytes.length)), bytes]);
  }
  if (value instanceof Uint8Array) {
    return Buffer.concat([Uint8Array.from(cborHead(2, value.length)), value]);
  }
  const parts: Uint8Array[] = [Uint8Array.from(cborHead(5, value.size))];
  for (const [key, item] of value) parts.push(cbor(key), cbor(item));
  return Buffer.concat(parts);
}

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest();

const b64url = (data: Uint8Array) => Buffer.from(data).toString("base64url");

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_DATA = 0x40;

export type SoftAuthenticator = {
  /** The id of the last passkey it created. */
  readonly credentialId: string;
  /** Answers `navigator.credentials.create()`. */
  register(
    options: PublicKeyCredentialCreationOptionsJSON,
  ): RegistrationResponseJSON;
  /** Answers `navigator.credentials.get()` with its last passkey. */
  authenticate(
    options: PublicKeyCredentialRequestOptionsJSON,
  ): AuthenticationResponseJSON;
};

/** Read on every answer, so a test can change them between two. */
export type SoftAuthenticatorSettings = {
  readonly origin: string;
  /** Default true; false: the user was present but not verified. */
  userVerified?: boolean;
  /** Overrides the origin the browser reports. */
  reportedOrigin?: string;
  /** Overrides the signature counter of the next assertions. */
  counter?: number;
};

export function createSoftAuthenticator(
  settings: SoftAuthenticatorSettings,
): SoftAuthenticator {
  let passkey: {
    id: Uint8Array;
    key: KeyObject;
    rpId: string;
    userHandle: string;
    counter: number;
  } | null = null;

  function flags(extra = 0): number {
    return (
      FLAG_USER_PRESENT |
      ((settings.userVerified ?? true) ? FLAG_USER_VERIFIED : 0) |
      extra
    );
  }

  function clientData(type: string, challenge: string): Buffer {
    return Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin: settings.reportedOrigin ?? settings.origin,
        crossOrigin: false,
      }),
    );
  }

  return {
    get credentialId() {
      if (passkey === null) throw new Error("no passkey yet");
      return b64url(passkey.id);
    },
    register(options) {
      const { privateKey, publicKey } = generateKeyPairSync("ec", {
        namedCurve: "P-256",
      });
      const jwk = publicKey.export({ format: "jwk" });
      const id = randomBytes(16);
      const rpId = options.rp.id ?? new URL(settings.origin).hostname;
      passkey = {
        id,
        key: privateKey,
        rpId,
        userHandle: options.user.id,
        counter: 0,
      };
      const coseKey = cbor(
        new Map<CborValue, CborValue>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(jwk.x ?? "", "base64url")],
          [-3, Buffer.from(jwk.y ?? "", "base64url")],
        ]),
      );
      const idLength = Buffer.from([id.length >> 8, id.length & 0xff]);
      const authData = Buffer.concat([
        sha256(rpId),
        Uint8Array.from([flags(FLAG_ATTESTED_DATA)]),
        Buffer.alloc(4),
        Buffer.alloc(16),
        idLength,
        id,
        coseKey,
      ]);
      const attestationObject = cbor(
        new Map<CborValue, CborValue>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      );
      return {
        id: b64url(id),
        rawId: b64url(id),
        type: "public-key",
        response: {
          clientDataJSON: b64url(
            clientData("webauthn.create", options.challenge),
          ),
          attestationObject: b64url(attestationObject),
          transports: ["internal"],
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
    authenticate(options) {
      if (passkey === null) throw new Error("no passkey yet");
      passkey.counter = settings.counter ?? passkey.counter + 1;
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(passkey.counter);
      const authData = Buffer.concat([
        sha256(options.rpId ?? passkey.rpId),
        Uint8Array.from([flags()]),
        counter,
      ]);
      const data = clientData("webauthn.get", options.challenge);
      const signature = sign(
        "sha256",
        Buffer.concat([authData, sha256(data)]),
        passkey.key,
      );
      return {
        id: b64url(passkey.id),
        rawId: b64url(passkey.id),
        type: "public-key",
        response: {
          clientDataJSON: b64url(data),
          authenticatorData: b64url(authData),
          signature: b64url(signature),
          userHandle: passkey.userHandle,
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
  };
}
