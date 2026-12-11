// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from "vitest/config";

export default defineConfig({
  // The same mapping as in the build (vite.config.ts): streamdown is a React
  // library and runs through preact/compat. Without it a test that renders agent
  // markdown would pull the real React out of the peer dependencies.
  resolve: {
    alias: {
      react: "preact/compat",
      "react-dom": "preact/compat",
      "react/jsx-runtime": "preact/compat/jsx-runtime",
      "react-dom/client": "preact/compat/client",
    },
  },
  test: {
    include: ["eval/**/*.test.ts", "test/**/*.test.ts", "test/**/*.test.tsx"],
    // test/*.test.mjs use Node's test runner (no third-party packages) and run
    // through `npm run test:native`, not under vitest.
    exclude: ["**/node_modules/**", "test/repo-invariants.test.mjs", "test/testsystem-invariants.test.mjs"],
    testTimeout: 20_000,
    // The global end of a test file lets queued preact flushes finish inside the
    // environment; see test/setup.ts.
    setupFiles: ["test/web/setup-preact.ts", "test/setup.ts"],
    // Analyzer tests talk to the local OpenSearch container; without a running
    // environment they skip themselves instead of blocking the run.
    hookTimeout: 30_000,
    // Test files run one after another: three files at once talk to the same
    // OpenSearch node with a 512 MB heap (the project rule forbids raising it),
    // and the parallel requests trip the circuit breaker ("Data too large").
    // One after another is slower, but it measures the application instead of
    // the memory pressure.
    fileParallelism: false,
  },
});
