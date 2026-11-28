# Agent instructions

`metered` is a public, open-source platform: a thin AI **gateway** that
relays consuming apps' calls to OpenAI, Gemini (Vertex AI) and Mistral
unchanged and meters their real cost per copy and attempt, and an **admin**,
the operator's passkey-protected interface to it. Read [`GLOSSARY.md`](GLOSSARY.md) for the words to use and
[`docs/adr/`](docs/adr/) before changing anything an ADR covers.

## Stack

Bun (workspaces, runtime, `bun:sqlite`), TypeScript strict, Hono for HTTP
(and Hono JSX for the admin's server-rendered pages: no SPA, no inline
script but the theme line allowed by its hash), Zod at every boundary, Vitest run under Bun, Biome for lint and
format. `bun run dev` runs the gateway, fake providers and the admin locally
with fictitious data.
Usage records live in one SQLite file in WAL mode (ADR 0007): no Postgres, no
Redis, nothing on the hot path that depends on another service. Containers
are distroless, non-root, read-only except the data volume.

Add a dependency only when the code needs it now; each one is a supply-chain
risk in a public repo.

## Layout

- `apps/gateway`: the gateway service (AGPL-3.0-or-later).
- `packages/protocol`: contracts shared with consuming apps: header names,
  schemas, client code (Apache-2.0). Code a consuming app may embed goes
  here, never in `apps/*`.
- `apps/admin`: the admin service (AGPL-3.0-or-later), the operator's
  interface. It reaches the gateway only through the gateway's signed
  internal API (ADR 0015), never its SQLite file or its code; its own
  SQLite holds passkeys, sessions and the audit log.
- `docs/adr/`: decisions. `docs/threat-model.md`: STRIDE model; update it
  when a change adds a boundary, a secret or a store.

## Rules

- **Public repository, history included.** Describe a consumer as "a
  consuming app". Never write the name of a deployment's client or of a
  person using it, a real price, a hostname, a private network name or a
  key, in code, docs, fixtures, commit messages or PR text. Prices and keys
  come from the operator's configuration at run time; examples use fictitious
  values.
- **No content.** The gateway never logs, stores or echoes prompts,
  documents, images or outputs; logs and usage records hold counters, refs,
  model, cost and status only (ADR 0005). A new log line or stored field
  proves this in a test.
- **Pass-through.** Request and response bodies go through unchanged,
  streaming included (ADR 0003).
- **Integers for money.** Costs in integer micro-units, credits in integer
  hundredths; no floating-point amount is stored (ADR 0004).
- **Recorded fixtures only.** Tests replay recorded, synthetic provider
  exchanges; no test reaches a live provider or needs a real key.
- **TDD.** Write code test-first with the `tdd` skill.
- **Module design.** Shape modules with the `codebase-design` skill: deep
  modules behind small interfaces, one name per concept.
- **Decisions.** A new hard-to-reverse decision gets an ADR, and a new
  domain term goes in `GLOSSARY.md`, with the `domain-modeling` skill. A
  question you cannot settle goes in the "Open questions" of the ADR or the
  README; ask instead of deciding.

## Checks

Run before every commit, all green:

```sh
bun run check          # typecheck, Biome (lint + format), tests
gitleaks git --staged  # if gitleaks is installed; CI runs it anyway
```

Then grep your diff and commit message for client names, hostnames, prices
and keys.

## Commits and pull requests

- English for code, comments, logs, docs, commits and PRs.
- Sign off every commit (`git commit -s`, DCO; see `CONTRIBUTING.md`).
- Subject: short and descriptive, optionally prefixed by the area
  (`Gateway: …`, `Protocol: …`, `CI: …`, `Docs: …`).
- One topic per pull request. Never merge your own pull request.
- Pin every GitHub Action by commit SHA with its version in a comment
  (`uses: owner/action@<sha> # vX.Y.Z`); look the SHA up with `gh api`.
