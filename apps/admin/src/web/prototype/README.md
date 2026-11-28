# Admin style prototype (throwaway)

PROTOTYPE, branch `prototype/admin-styles`, never merged to main.

Question: « Quel style et quelle structure pour l'admin de metered ? »

Four variants of every admin screen, on the admin's own routes, switchable
with `?variant=A|B|C|D`, the floating bar at the bottom or the ← → keys:

- A « Sobre »: today's admin, tidied up.
- B « Console »: dark ops console, sidebar, ⌘K palette, dense tables.
- C « Finance »: editorial report, serif, large figures, margin charts.
- D « Cartes »: friendly SaaS, one card per client with a balance gauge.

Run from the repository root:

```sh
bun run prototype
```

It starts the admin on `http://localhost:4321` with fictitious data in
memory and **no passkey sign-in** (bypassed in `prototype-main.ts`, on this
branch only). The clients, invoices, ledger and statements screens are
prototype-only routes with stub data; every button opens a stub state and
changes nothing. The variants are off unless `METERED_PROTOTYPE=1`, and
never when `NODE_ENV=production`.
