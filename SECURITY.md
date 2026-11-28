# Security policy

## Reporting a vulnerability

Report vulnerabilities **privately**, through GitHub:
[open a private security advisory](https://github.com/iamlucasb/metered/security/advisories/new).
Please do not open a public issue, pull request or discussion about it.

Include what you can: the affected component (`apps/gateway`,
`packages/protocol`, CI), the version or commit, the steps to reproduce, and
the impact you expect. Never include real secrets, real prompts or personal
data in a report; synthetic examples are enough.

The maintainer acknowledges the report in the advisory, works on a fix in a
private fork of the advisory, and publishes the advisory with the fix. You
are credited unless you ask not to be.

## Supported versions

The project is before its first release: only the latest commit of `main` is
supported.

## Scope

The threat model is in [`docs/threat-model.md`](docs/threat-model.md).
Reports about a self-hosted instance's configuration (exposed ports, leaked
keys of an operator) go to that operator, not here.
