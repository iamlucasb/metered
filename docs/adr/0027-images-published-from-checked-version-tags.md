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
