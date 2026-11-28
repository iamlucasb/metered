# Contributing

Thanks for your interest. This is a small project with one maintainer:
please open an issue to discuss a change before writing a large pull request.

## Set up

You need [Bun](https://bun.sh) (the version is in `package.json`,
`packageManager`).

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check   # typecheck, lint, format check, tests
```

`bun run format` fixes formatting.

## Rules

- **No content, no secrets, no real data.** Never log, store or commit
  prompts, documents or model outputs; never commit keys, real prices,
  hostnames or the names of a deployment's clients. Test fixtures are
  synthetic. See [ADR 0005](docs/adr/0005-no-content-kept.md) and
  [ADR 0009](docs/adr/0009-open-source-from-day-one.md).
- **Tests never call a live provider.** They replay recorded, synthetic
  provider exchanges.
- **Run [gitleaks](https://github.com/gitleaks/gitleaks) before you
  commit**: `gitleaks git --staged` (CI runs it on the whole history too).
- Use the words of [`GLOSSARY.md`](GLOSSARY.md). A decision that is hard to
  reverse gets an ADR in [`docs/adr/`](docs/adr/).
- Code, comments, commit messages and docs are in English.

## Developer Certificate of Origin

Contributions are accepted under the
[Developer Certificate of Origin 1.1](https://developercertificate.org/).
Sign off every commit to certify you wrote it or have the right to submit it
under the project's licences:

```sh
git commit -s
```

This adds a `Signed-off-by: Your Name <you@example.com>` line, matching the
commit author. Pull requests with unsigned commits cannot be merged.

## Licences

By contributing, you agree that your contribution is licensed under the
licence of the directory it lands in: AGPL-3.0-or-later for `apps/*` and the
rest of the repository, Apache-2.0 for `packages/protocol`. See the README.

## Pull requests

- One topic per pull request, with a title that says what changes.
- Commit subjects: short, imperative or descriptive, optionally prefixed by
  the area (`Gateway: …`, `Protocol: …`, `CI: …`, `Docs: …`).
- CI must be green: typecheck, lint, format, tests, gitleaks, CodeQL.
