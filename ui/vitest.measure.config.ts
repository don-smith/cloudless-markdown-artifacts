/// <reference types="vitest/config" />
import { defineConfig } from "vite";

/** The on-demand real-root measurement (`scripts/measure-root.mjs`); not part of `npm test`. */
export default defineConfig({
  test: {
    include: ["measure/**/*.measure.ts"],
    setupFiles: ["src/testing/setup.ts"],
    fileParallelism: false,
  },
});
