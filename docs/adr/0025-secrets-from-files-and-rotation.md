---

## status: accepted

# Secrets read from files, and rotated with two keys at a time

The gateway's secrets (the provider keys and the service account key) were
environment variables, read from a host file by Docker. An environment is
shown by `docker inspect` to anyone with the Docker socket, and by
`/proc/<pid>/environ` inside the container. The admin's key pair could only
be replaced by restarting both services at once, with no overlap.

## Decision

- **`_FILE` variants.** Each secret of the gateway, `OPENAI_API_KEY`,
  `MISTRAL_API_KEY` and `GOOGLE_SERVICE_ACCOUNT_JSON`, may be read from the
  file that `<NAME>_FILE` names; its final newline is dropped. Setting both
  forms, an unreadable file or an empty one stops the gateway at start,
  naming the variable, never the path or the value. The plain variables
  still work.
- **A secrets directory.** The compose mounts a host directory read-only at
  `/run/secrets/metered` (`GATEWAY_SECRETS_DIR`); `gateway.env` names the
  files there. The files belong to root, readable by the container's group
  (65532) only (mode 440).
- **Two admin keys during a switch.** `ADMIN_PUBLIC_KEY` takes one Ed25519
  public key, or two separated by a comma. The operator adds the new public
  key next to the old one, restarts the gateway, switches the admin to the
  new private key, then removes the old public key. The apps' signing keys
  and the app keys already allow two at a time (ADR 0014, ADR 0019).
- **Rotation.** Every 90 days, and at once on any doubt: the provider keys
  and the service account key (new key at the provider, file replaced,
  gateway restarted, old key deleted), the admin's key pair as above, the
  app keys and the apps' signing keys. The runbook gives the steps.

## Considered options

- **Docker or compose `secrets:` with `file:`.** Outside Swarm, compose
  mounts each file as is, without the owner or mode Swarm sets; one
  directory is as safe, and a provider left out needs no empty file.
- **A secrets vault.** A service more to run and protect for one operator
  on one host (ADR 0023, deviation 1).

## Consequences

- `docker inspect` no longer shows the provider keys when they come from
  files; root on the host still reads them, as before.
- The admin's own secrets, `ADMIN_SIGNING_KEY` and `SMTP_PASSWORD`, have
  the same `_FILE` variants, with the same rules. The compose mounts a
  directory of their own (`ADMIN_SECRETS_DIR`) at `/run/secrets/metered`
  in the admin's container only: neither service reads the other's
  secrets.
