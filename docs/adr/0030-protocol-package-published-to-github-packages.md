---

## status: accepted

# The protocol package published to GitHub Packages, versioned on its own

Consuming apps need the protocol's contracts (request signing, the
consumption API's schemas, header names, error types) without copying
code from this repository. The workspace packages were named `@metered/*`
and private; the published name was an open question of the README.

## Decision

- **Name.** `packages/protocol` is published as
  `@iamlucasb/metered-protocol`, Apache-2.0 (ADR 0010). The services stay
  private workspace packages named `@metered/*`.
- **Registry.** GitHub Packages (`https://npm.pkg.github.com`), public:
  the consuming apps already resolve the `@iamlucasb` scope there. Not
  npmjs.
- **Its own version.** The package follows Semantic Versioning on its own,
  apart from the services' version tags (ADR 0027): a contract may be
  published before the gateway that answers it. Its
  [`CHANGELOG.md`](../../packages/protocol/CHANGELOG.md) says, for each
  version, which gateway version its headers, error types and fields need.
- **Built, not sources.** The package ships `dist/` (ES modules and type
  declarations, built by `tsc`), its `LICENSE` and `README.md`, and nothing
  else; its `exports` name the build, so a Node, Bun or Next.js app reads it
  as any package. In the workspace, `tsc`, Bun and Vitest resolve it to its
  sources by the `paths` of `tsconfig.base.json`, so the services and their
  images need no build of it.
- **Strict contracts.** The schemas stay strict, as in the services: an
  app on an older version refuses a field or an error type it does not
  know. A new field or error type the apps read is a new minor version,
  which the apps take before the gateway sends it; until then,
  `readMeteredError` finds no metered error in an unknown type.
- **Published after merge.** The maintainer publishes a version from
  `main`, once its CI is green, with `npm publish` in `packages/protocol`
  (`prepublishOnly` builds it).

## Considered options

- **npmjs.** Free of a registry setting in the apps, but the consuming apps
  resolve the scope on GitHub Packages.
- **The package's version locked to the services'.** One number to follow,
  but publishing a new contract would wait for a release of the services,
  and the number would not say which gateway it needs.
- **Shipping the TypeScript sources.** No build, but a Node app or a
  bundler that does not compile `node_modules` cannot read them.
- **A `bun` export condition to the sources.** No `paths` needed, but Bun
  would look for sources the published package does not hold.

## Consequences

- An app installs it with `@iamlucasb:registry=https://npm.pkg.github.com`
  in its `.npmrc`, and a token that may read packages (GitHub Packages asks
  for one even for a public package).
- Images copy `tsconfig.base.json` and the service's `tsconfig.json`, so
  that Bun finds the `paths`.
- A change of a contract the apps read is a new version of the package,
  with its changelog entry. The package also holds the contracts between
  the services (internal API, price list), exported as before: a change of
  those is a new version too, though no app reads them.
- The package's typecheck also checks its build configuration, so a broken
  build fails `bun run check`, not the publication.
