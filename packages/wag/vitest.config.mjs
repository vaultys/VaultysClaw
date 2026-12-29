import { defineConfig } from "vitest/config";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Pure logic, no global setup. The workspace packages are aliased to source for
// the reason given in packages/trust/vitest.config.mjs: `import` resolves to a
// gitignored dist that may be stale.
export default defineConfig({
  resolve: {
    alias: {
      "@vaultysclaw/policy": resolve(__dirname, "../policy/src/index.ts"),
      "@vaultysclaw/trust": resolve(__dirname, "../trust/src/index.ts"),
    },
  },
  test: {
    globals: true,
    environment: "node",
    include: ["__tests__/**/*.test.ts"],
  },
});
