import { defineConfig } from "vite";

import { HARNESS_CSP } from "./policy";

/**
 * Builds the harness page and previews it with the Package frame's CSP on every response. Run it
 * from `ui/`, as `npm run test:csp` does.
 */
export default defineConfig({
  root: "csp-harness",
  build: { outDir: "dist", emptyOutDir: true },
  preview: {
    strictPort: true,
    headers: { "Content-Security-Policy": HARNESS_CSP },
  },
});
