// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Vite build of the loader as a standalone IIFE file (task 5.1).
 *
 * `Custom_Script_Logged_In` includes the loader as a classic script
 * (`<script src="…/static/loader.js" defer>`), hence IIFE and not ESM.
 * A build of its own, because Vite emits IIFE for exactly one entry point.
 */

import { defineConfig } from "vite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  build: {
    outDir: join(root, "web", "dist"),
    emptyOutDir: false,
    lib: {
      entry: join(root, "web", "loader", "loader.ts"),
      formats: ["iife"],
      name: "RcSearchLoader",
      fileName: () => "loader.js",
    },
    rollupOptions: {
      output: { extend: true },
    },
  },
});
