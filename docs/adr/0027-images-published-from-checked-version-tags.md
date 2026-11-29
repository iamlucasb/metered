---

## status: accepted

# Images published from checked version tags only

The images workflow published and signed an image on every push to `main`
and every tag, whether the CI checks of that commit passed or not: the
signature proved where an image was built, not that its code was checked.
No scan looked for known vulnerabilities in the dependencies or the base
image, and the CI installed dependencies with their lifecycle scripts
allowed.

## Decision

- **Version tags only.** An image is published only from a tag `vX.Y.Z`;
  nothing is published from a branch. A deployment runs a tagged image,
  pinned by digest, whose cosign certificate names
  `refs/tags/vX.Y.Z` of this repository's images workflow.
- **Checked on the same commit.** On a tag, the images workflow first runs
  the CI workflow (typecheck, lint, tests, gitleaks, OSV) on that commit,
  and scans each image; the publish job needs both.
- **Scans.** OSV-Scanner reads `bun.lock` on every CI run: any known
  vulnerability fails it. Trivy scans each image on every pull request and
  tag: a high or critical vulnerability with a fix fails it. Both tools are
  downloaded by version and checked against their release checksum, like
  gitleaks.
- **A protected environment.** The publish job runs in the GitHub
  environment `release`, which the repository restricts to `v*` tags (and,
  if the operator wants, to a reviewer's approval).
- **No lifecycle scripts.** CI installs with `--ignore-scripts`, as the
  Dockerfiles already do.

## Considered options

- **`workflow_run` after CI.** Publishes after CI, but runs from the
  default branch's workflow file and needs care to build the right commit;
  calling CI from the images workflow keeps one run, one commit.
- **Keep `main` images.** Handy for trying `main`, but a moving image can
  end up deployed; tagging a version is cheap.
- **Grype.** As good a choice as Trivy; Trivy also reads the Debian base of
  the distroless images.

## Consequences

- Deploying needs a tag: the operator tags `main` once its CI is green.
- A vulnerability published between two dependency updates fails the next
  run until it is updated or, if it does not apply, ignored with a note in
  the scanner's configuration.
- The `release` environment and its tag rule are set in the repository's
  settings, outside the code (runbook, "Releasing").

## Exception while the workflows cannot run (2026-11-29)

GitHub Actions cannot run for this repository for now, so the images
workflow cannot publish a version. Until it can again:

- **From a clean clone of the tag.** The maintainer publishes a version
  with a local script, from a fresh clone of the annotated tag `vX.Y.Z`,
  which must be on `main`; never from a working copy.
- **The same checks first.** The script runs, on that commit, what the
  workflows run: install without lifecycle scripts, typecheck, Biome,
  tests, gitleaks on the whole history, OSV-Scanner on `bun.lock`, the
  stack test, and Trivy on each image (linux/amd64 and linux/arm64). Any
  failure stops it. It refuses a version already on GHCR.
- **The same images.** Both platforms, provenance and SBOM attestations,
  tags `X.Y.Z`, `X.Y`, `latest` and `sha-<commit>`.
- **No cosign signature.** Only the workflow's OIDC identity can sign
  them as the runbook verifies; the images of such a version are not
  signed, and the release notes of the tag say so and give their digests.
- **Pinned by digest, always.** A deployment runs such an image only by
  the digest given in the tag's release notes, never by a tag.

The next version published once the workflows run again goes back to the
decision above, signature included.
