# @iamlucasb/metered-protocol

The contract between [metered](https://github.com/iamlucasb/metered) and
the apps that call it: Ed25519 request signing, the schemas of the
consumption API, header names and error types. Apache-2.0.

## Install

The package is on GitHub Packages. In the app's `.npmrc`, with a token
that may read packages:

```
@iamlucasb:registry=https://npm.pkg.github.com
```

```sh
npm install @iamlucasb/metered-protocol
```

It is an ES module, with type declarations, for Node 22 or later, Bun and
bundlers such as Next.js'. It depends on `zod` only.

## Use

Sign a request to the consumption API with the app's private key, under
the app's name:

```ts
import {
  CONSUMPTION_API_PATHS,
  creditBalanceSchema,
  readRequestSigner,
} from "@iamlucasb/metered-protocol";

// signingKey: the app's base64url PKCS #8 Ed25519 private key, from its secrets.
const signer = readRequestSigner(signingKey, "sample-app");
const url = `${gatewayUrl}${CONSUMPTION_API_PATHS.balance}`;
const response = await fetch(url, {
  headers: {
    authorization: `Bearer ${appKey}`,
    ...signer.sign({ method: "GET", url, body: new Uint8Array() }),
  },
});
const balance = creditBalanceSchema.parse(await response.json());
```

Tell an error metered produces from a provider's, which goes through
unchanged; read the live balance a relayed response carries:

```ts
import {
  readBalanceHeaders,
  readMeteredError,
} from "@iamlucasb/metered-protocol";

const error = readMeteredError(response.status, response.headers, body);
if (error?.type === "credits_exhausted") {
  // error.balanceHundredths, error.thresholdHundredths, error.version
}
const live = readBalanceHeaders(response.headers);
```

Ask for a region per call with a path prefix, `/<region>/` before the
relayed path (`/eu/openai/responses`, `/eu/genai/v1beta/models/…`): the
gateway relays the call there or answers `region_not_served`, never
relaying it elsewhere. Only `eu` is defined today; `regionSchema` checks
a label (a letter first, then `a-z 0-9 -`); a first segment that is not
one is not a prefix, and the gateway answers `404 unknown_route`.

```ts
if (error?.type === "region_not_served") {
  // Not sent anywhere; a retry gets the same answer.
}
```

Amounts are integer hundredths of a credit. Every call that completes is
debited at the admin's next sync, `internal` calls included; a call that
fails never is. The consumption report says a copy is finished: it gives
its receipt and its statement line, whose debit may grow as later calls
of the copy are debited, and debits nothing itself. The whole contract is
in
[`docs/consuming-apps.md`](https://github.com/iamlucasb/metered/blob/main/docs/consuming-apps.md).

## Versions

The package has its own version. Some headers, error types and fields need
a gateway newer than others: its
[changelog](https://github.com/iamlucasb/metered/blob/main/packages/protocol/CHANGELOG.md)
says which.
