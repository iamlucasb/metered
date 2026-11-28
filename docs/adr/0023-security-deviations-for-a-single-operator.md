---

## status: accepted

# Security deviations accepted for a single operator

The platform targets
[OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0_release/5.0/en)
level 3 for the gateway, the admin and the link between them
([threat model](../threat-model.md)). An instance is run by one operator,
on one host. A few level 3 (and one level 2) requirements assume an
organisation or a fleet; we deviate from them, each time with the
compensating controls below. Each deviation is revisited when its
assumption stops holding: a second person, a second host, clients billed
for real.

## 1. No hardware security module or secrets vault

The provider keys, the service account key and the admin's signing key are
files on the host, not keys in an HSM or a vault (ASVS 13.3.3).

Compensations: root-owned files of mode 600 (440, readable by the
container's group, for the gateway's secret files), given to the containers
at start and never in the repository or an image; the gateway's secrets
read from files rather than its environment (ADR 0025); startup errors name
a variable, never its value; every app key added or revoked is logged by the
gateway, wherever the change comes from; backups are encrypted to keys
whose private halves stay off the host; a rotation every 90 days, and at
once on any doubt, two admin keys accepted during the switch (runbook,
ADR 0025).

## 2. Synced passkeys (AAL2), no hardware authenticator required

Already written in ADR 0016 (ASVS 6.3.3). Compensations there: user
verification required, a passkey check younger than 15 minutes before any
sensitive operation, sessions bound to 12 hours, the private network, the
audit log. A hardware security key enrols like any passkey and is the way
up.

## 3. A fixed key per consuming app

Already written in ADR 0006 (ASVS 13.2.1, level 2). Compensations: one key
per app and per environment, only its hash stored, the internal network
only, a ceiling on concurrent calls per key, every key change logged. The
safety caps and the operations and models allowed per key that ADR 0006
asks for are a **condition** of this deviation; they are enforced since
ADR 0024, and a model without a price is refused by default.

## 4. No mutual TLS between services on the same host

The admin and the gateway's internal API talk over plain HTTP on an
internal Docker network (ASVS 12.3.5).

Compensations: networks marked internal, shared by these services only;
every request signed with Ed25519 over its method, host, path, query and
body digest, tagged for its API, valid 60 seconds, each nonce once, kept
across restarts, signatures made before the gateway started refused; the
signature checked before the body is read (ADR 0015, ADR 0026). If a service moves to another machine, the link goes through a
private network restricted to that service and port, and this deviation is
revisited.

## 5. No approval by a second person

Sensitive operations are approved by the operator alone (ASVS 2.3.5).

Compensations: a recent passkey check before each one, the append-only,
hash-chained audit log (ADR 0017), the monthly check of usage against the
providers' invoices. Before clients are billed for real: limits on
amounts, a delay to cancel, alerts by mail and a nightly reconciliation.

## 6. Logs and audit log on the same host, for now

The gateway's logs and the admin's audit log live on the host they
describe (ASVS 16.4.3).

Compensations: logs hold metadata only (ADR 0005), bounded in size; the
audit log is hash-chained and its head can be noted off the server after
each sensitive operation (ADR 0017). Planned: the head signed and sent off
the host every night, then the logs shipped off the host.
