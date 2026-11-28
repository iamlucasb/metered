---

## status: accepted

# Direct-route fallback lives in the consuming app

The gateway is a single point of failure for every AI call of the apps
behind it. The fallback is **not** in the gateway: each consuming app keeps
its direct provider keys in reserve and, when the gateway is down for long,
its operator switches the app's route setting for each provider family
(`OPENAI_ROUTE`, `GEMINI_ROUTE`, `MISTRAL_ROUTE` on the calling side) back to
the provider. Calls made on a direct route are **not metered by the
gateway**: their cost is measured by the app alone, as before the gateway.

Rules that follow:

- The gateway has a health check and restarts on failure; it does not try to
  route around its own outage.
- The procedure to switch back to direct routes is written in the
  self-hosting docs, with the gap it leaves in the usage records.
- The admin, later, must tolerate copies with no gateway usage records (the
  app's own measure is the only one for them).
