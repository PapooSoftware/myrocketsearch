// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Vite build of the results page (plan task 5.2). It is served under
 * `{basePath}/app/`; the hashes in the file names make caching harmless.
 * `base: "./"` keeps the references relative so that the same build runs under
 * any prefix.
 */

import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: join(root, "web"),
  base: "./",
  plugins: [preact()],
  // streamdown is a React library (Apache-2.0) and renders only through
  // preact/compat. The mapping applies to the build; the package itself loads
  // only when the agent view is opened (dynamic import), so that the results
  // page stays lean.
  resolve: {
    alias: {
      react: "preact/compat",
      "react-dom": "preact/compat",
      "react/jsx-runtime": "preact/compat/jsx-runtime",
      "react-dom/client": "preact/compat/client",
    },
  },
  build: {
    outDir: join(root, "web", "dist"),
    emptyOutDir: true,
    rollupOptions: {
      input: join(root, "web", "app", "index.html"),
    },
  },
});
