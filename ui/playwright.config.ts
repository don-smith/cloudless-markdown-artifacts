import { defineConfig, devices } from "@playwright/test";

const PORT = 4317;

/**
 * The WebKit CSP harness (`npm run test:csp`). WebKit is the engine Tauri uses on macOS and
 * Linux. `CSP_HARNESS_WEBKIT` may name another WebKit executable, for a host where Playwright's
 * own build lacks system libraries.
 */
export default defineConfig({
  testDir: "csp-harness",
  testMatch: "*.e2e.ts",
  timeout: 120_000,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${PORT}` },
  projects: [
    {
      name: "webkit",
      use: {
        ...devices["Desktop Safari"],
        launchOptions: process.env.CSP_HARNESS_WEBKIT ? { executablePath: process.env.CSP_HARNESS_WEBKIT } : {},
      },
    },
  ],
  webServer: {
    command: `vite build --config csp-harness/vite.config.ts && vite preview --config csp-harness/vite.config.ts --host 127.0.0.1 --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
