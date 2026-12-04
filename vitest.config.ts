import { defineConfig } from "vitest/config";

// Each workspace is a project that extends this config, so that it resolves
// the protocol package to its sources by the `paths` of `tsconfig.base.json`,
// as `tsc` and Bun do: the package's `exports` name its build, for the apps
// that install it.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    projects: ["apps/admin", "apps/gateway", "packages/protocol"].map(
      (root) => ({ extends: true, test: { name: root, root } }),
    ),
  },
});
