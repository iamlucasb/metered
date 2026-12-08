# Changelog of `@iamlucasb/metered-protocol`

The notable changes of each version of the package. It follows
[Semantic Versioning](https://semver.org) on its own, apart from the
services' versions ([ADR 0030](../../docs/adr/0030-protocol-package-published-to-github-packages.md)):
each entry says which gateway version its contracts need. Before 1.0.0, a
minor version may change a contract.

## [Unreleased]

### Needs a gateway after 0.4.0, not released yet

- What the admin debits at each sync, on the gateway's internal API
  (`endedCallsPageSchema`, `EndedCallsPage`, `copyCallsSchema`,
  `CopyCalls`, `INTERNAL_API_PATHS.endedCalls`): the calls ended after a
  usage record, per app and copy ref, completed ones apart from failed
  ones; and a client state may name the last usage record its balance
  debited (`debitedThroughUsageId`, optional), the live balance then
  deducting the calls after it
  ([ADR 0039](../../docs/adr/0039-every-completed-call-debited-at-the-next-ledger-sync.md)).
  For the admin; a consuming app has no use for them.
- The alerts the gateway counted since it started, on its internal API
  (`gatewayAlertsSchema`, `GatewayAlerts`, `gatewayAlertCountSchema`,
  `GatewayAlertCount`, `alertModelSchema`,
  `INTERNAL_API_PATHS.gatewayAlerts`), for the operator's mails
  ([ADR 0040](../../docs/adr/0040-operator-mails-from-a-durable-queue-and-the-gateways-alert-counts.md)).
  For the admin; a consuming app has no use for them.
- No change of the consumption API's shapes. What they mean: every
  completed call is debited, `internal` ones included, and the report no
  longer debits; a statement line's `debitedHundredths` is the copy's
  debits so far, which may grow after its report, and `refunded` says all
  of them were given back.

## [0.5.0] - 2026-12-05

### Needs gateway 0.4.0

- The error type `region_not_served` (`400`): a call whose path prefix,
  `/<region>/` before the relayed path (`/eu/openai/responses`), names a
  region the gateway does not serve for its provider, or an unknown label.
  The call was not sent anywhere; do not retry it. `regionSchema`, now in
  `region.ts`, is the label's syntax: 2 to 31 characters of `a-z 0-9 -`,
  starting with a letter
  ([ADR 0037](../../docs/adr/0037-the-region-chosen-per-call-and-enforced-by-the-gateway.md)).
- `providerLocationSchema` checks the price list's `region` field, a
  provider's location, instead of `regionSchema`: the same syntax, so
  every price list stays valid.

## [0.4.0] - 2026-12-04

### Needs a gateway after 0.1.0, not released yet

- Each client's live balance on the gateway's internal API
  (`clientLiveBalanceSchema`, `clientLiveBalancesSchema`,
  `ClientLiveBalance`, `INTERNAL_API_PATHS.clientLiveBalances`): its
  balance as the gateway counts it before each call, the blocking
  threshold, whether its calls are refused, and the version and time of
  the state it starts from
  ([ADR 0033](../../docs/adr/0033-balance-alert-mails-follow-the-blocking-threshold.md)).
  For the admin; a consuming app has no use for it.

## [0.3.0] - 2026-12-04

### Needs a gateway after 0.1.0, not released yet

- `/v1/balance` always holds `thresholdHundredths`, `version` and
  `blocked`: `creditBalanceSchema` refuses a balance without them, as a
  gateway 0.1.0 sends it. `balanceHundredths` is the client's live balance,
  the same as the `X-Metered-Balance` header, and `asOf` when the gateway
  received the client state it starts from
  ([ADR 0032](../../docs/adr/0032-the-gateway-refuses-calls-under-the-threshold-on-a-live-balance.md)).
  Take this version once the gateway that refuses calls is deployed; 0.2.0
  reads its balances too.
- The client state the admin sends the gateway's internal API
  (`clientStateSchema`, `clientStatesSchema`, `ClientState`,
  `INTERNAL_API_PATHS.clientStates`): each client's balance, blocking
  threshold (`blockingThresholdHundredths`), client rate
  (`rateHundredthsPerMillionUsd`) and apps, under a version
  ([ADR 0031](../../docs/adr/0031-versioned-client-states-sent-to-the-gateway.md)).
  For the admin; a consuming app has no use for it.

## [0.2.0] - 2026-12-04

The first published version.

### Works with the gateway 0.1.0

- Ed25519 request signing (`readRequestSigner`,
  `generateRequestSigningKeys`, `createSignedRequestVerifier`), tagged per
  API.
- The consumption API: `CONSUMPTION_API_PATHS`, `IDEMPOTENCY_KEY_HEADER`,
  the schemas of `/v1/consumptions` (report and receipt), `/v1/balance`
  and `/v1/statement`.
- The usage refs: `USAGE_REF_HEADERS` (`X-Copy-Ref`, `X-Attempt-Ref`),
  `usageRefSchema`, `readUsageRefs`.
- `METERED_ERROR_STATUS` and `meteredErrorSchema`: the error types the
  gateway 0.1.0 already answers, with their status, in the body
  `{ "error": { "type", "message" } }`, `balance_unknown` (503) of
  `/v1/balance` included.

### Needs a gateway after 0.1.0, not released yet

- `METERED_HEADERS.balance`, `threshold`, `version`, `asOf`
  (`X-Metered-Balance`, `X-Metered-Threshold`, `X-Metered-Version`,
  `X-Metered-As-Of`) and `readBalanceHeaders`: the live balance on each
  relayed response. A gateway 0.1.0 does not send them;
  `readBalanceHeaders` finds nothing.
- `METERED_HEADERS.error` and `requestId` (`X-Metered-Error`,
  `X-Metered-Request-Id`) and `readMeteredError`: a gateway 0.1.0 does not
  send them; `readMeteredError` finds no metered error without them.
- The error types `credits_exhausted` (402, with `balanceHundredths`,
  `thresholdHundredths` and `version`), `app_not_attached` (403), and
  `balance_unknown` (503) on AI calls.
- The fields `thresholdHundredths`, `version` and `blocked` of
  `/v1/balance`, optional until then.
