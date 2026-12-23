/// <reference types="vitest/config" />
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    lib: {
      entry: "src/index.ts",
      formats: ["es"],
      fileName: () => "index.js",
    },
    rolldownOptions: {
      // The Package declares one UI entrypoint: lazily imported Shiki and Mermaid stay in it.
      // Library mode keeps whitespace by default; minifying it keeps the entrypoint under 5 MiB.
      output: { codeSplitting: false, minify: true },
    },
  },
  test: {
    setupFiles: ["src/testing/setup.ts"],
  },
});
