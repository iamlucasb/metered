---

## status: accepted

# Open source from day one

The repository is public from its first commit. Security never relies on
the code being secret, and the core stays multi-client even with a single
operator and a single consuming app today. What belongs to one instance
(client names, contacts, prices, keys, hostnames, deployment configuration,
usage data) lives outside this repository, in the operator's private
configuration.

Rules that follow:

- **Nothing private in the repository, history included**: no client or
  person name of a deployment, no real price, no hostname or private network
  name, no key. Configuration comes from the environment; examples use
  fictitious values.
- **Consumers are generic.** A consuming app is described by the protocol it
  speaks, never by name. The integration code of a given app lives in that
  app's repository.
- **gitleaks** scans every pull request and push in CI, and contributors run
  it before committing.
- **Supply chain**: frozen lockfile, few dependencies, Renovate with a
  minimum release age, every GitHub Action pinned by commit SHA, least
  privilege for `GITHUB_TOKEN`, CodeQL and OpenSSF Scorecard.
- **Private vulnerability reporting** through GitHub security advisories
  (`SECURITY.md`); a public threat model (`docs/threat-model.md`).

## Considered options

- **Private first, publish later.** Publishing later means auditing the whole
  history for leaks at the worst moment; starting public makes every commit
  meet the rule.
