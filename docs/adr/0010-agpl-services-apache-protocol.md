---

## status: accepted

# AGPL for the services, Apache-2.0 for the protocol, DCO for contributions

The services (`apps/*`) are licensed **AGPL-3.0-or-later**: nobody can turn
them into a closed hosted service, and a self-hoster who modifies them
publishes their changes. The shared contracts (`packages/protocol`: schemas,
API description, signature checks, client SDK) are licensed **Apache-2.0**,
so a proprietary consuming app can embed them without copyleft questions.
Calling the services over HTTP does not make an app a derivative work;
copying AGPL code into it would, which is why the code an app embeds lives in
the Apache-2.0 package.

Contributions are accepted under the **Developer Certificate of Origin**
(`Signed-off-by` on every commit), not a contributor licence agreement.

## Considered options

- **MIT or Apache-2.0 everywhere.** Lets anyone run a closed fork as a
  service.
- **A CLA.** Only needed to sell a dual licence later; heavier for
  contributors. Revisit if dual licensing ever becomes a goal.
