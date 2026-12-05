---

## status: accepted

# The gateway reached over a private WireGuard-based network

ADR 0006 accepts a fixed key per app because the gateway listens on an
internal Docker network shared with the consuming app, on the same host: no
packet of a call leaves the machine, and only the app's containers reach
the gateway. It foresaw the other case: "if a service ever moves to another
machine, the link goes through a private WireGuard-based network restricted
to that service and port, and this ADR is revisited". A deployment may run
the gateway on a host of its own, the consuming app calling it over such a
network: a mesh VPN built on WireGuard (a tailnet, for instance), whose
agent on the gateway's host forwards one port of the private network to
the gateway's port on the host's loopback.

That link weakens ADR 0006's assumptions four ways:

1. **The calls leave the host.** The app key and the content of every call
   cross the network between the two hosts, in plain HTTP inside the
   tunnel: their confidentiality rests on WireGuard alone. If the VPN agent
   on the app's host stops, its routes go with it, and a packet to the
   gateway's private address may take the default route, in clear, on the
   hosting provider's network. The call then fails, but the request, key
   included, has left.
2. **Who can reach the port** is whoever the private network's access rules
   let through, not the app's containers: by default, often every device
   of the network.
3. **The access rules live in the network's control plane**: a change of
   policy, a new device or a compromised account opens the port without
   any change on either host.
4. **The gateway sees the forwarder's address** (the loopback): it knows
   nothing of the caller but its app key.

## Decision

The gateway may be reached over a private WireGuard-based network, with
**all** the compensations below; without any one of them, it stays on the
app's host (ADR 0006).

- **The port, for the app's host alone.** The network's access rules let
  the app's host (a node tagged for it, never a person's device) reach the
  gateway's forwarded port, and nothing else reach it. The gateway's host
  gets its own tag and no access to other nodes: a compromised gateway host
  does not open the app's host or the operator's devices. Its other ports
  (SSH, the admin, the host's management interface) are open to the
  operator's devices only. The rules carry tests where the network supports
  them (the app's host accepted on the port; any other node, and the
  gateway's host towards the others, refused), and new devices need the
  operator's approval (or the network's lock, if it has one).
- **Nothing in clear outside the tunnel.** On the app's host, a firewall
  rule drops every packet to the gateway's private address, or to the
  private network's range, that would leave by another interface than the
  tunnel's. A stopped agent then fails closed: the call fails before
  anything is sent.
- **TLS, optional.** The agent may terminate TLS on the gateway's host with
  a certificate for its private name, and the app call `https://` that
  name: the key and the content stay encrypted even if the firewall rule
  is lost. It needs a forward that keeps a connection open for the
  6-minute calls (ADR 0003) and a certificate the agent renews; WireGuard
  already encrypts the link, so each deployment chooses.
- **The gateway's port on the loopback only**, published under an explicit
  port that the compose's environment sets (no default to fall back to),
  forwarded as plain TCP to the private network alone, never to the
  Internet (no public funnel), and nothing else listening behind it. The
  internal API (ADR 0015) stays on the admin's network, never forwarded.
- **The keys, as narrow as the link is wide.** The app's key lists its
  operations and models and carries low safety caps (ADR 0024); it is
  rotated every 90 days and at once on any doubt (ADR 0025); the provider
  keys are the gateway's own, with budgets at each provider, distinct from
  the keys the app keeps for its direct routes (ADR 0008): the costs can
  then be checked against the invoices, and one revocation cuts one path.
- **Alerts.** Refusals of an invalid app key, a safety cap reached and a
  restart of the gateway are watched (runbook, "Alerts").

## Considered options

- **mTLS between the app and the gateway.** The providers' SDKs the apps
  use send a fixed key and no client certificate (ADR 0006); a sidecar on
  the app's host would add a service to run for what WireGuard already
  gives: an authenticated, encrypted link per node.
- **A public HTTPS route with the app key.** The key would be the only
  barrier between the Internet and the providers' accounts.
- **An SSH tunnel.** Encrypted too, but one more long-lived process per
  host to supervise, and no access rules beyond the host's own.
- **Keeping the gateway on the app's host.** Still the default
  (`deploy/compose.yaml`, ADR 0006); this variant is for an app whose host
  the operator does not want to share.

## Consequences

- The runbook describes the variant ("The gateway on another host"), and
  the threat model its boundary.
- ADR 0006's "internal network only" holds for this link only with the
  compensations above; ADR 0023's fixed-key deviation (3) and its "no mutual
  TLS" one (4) are revisited by this ADR for the link between the app and
  the gateway. The admin and the gateway stay on one host, on their
  internal network.
- The gateway cannot tell which node called: the access rules and the app
  key together say who may.
- The private network's control plane is trusted: an account that can
  change its rules can open the port. Its own sign-in protections
  (hardware keys, device approval, lock) are part of the deployment.
