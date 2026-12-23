/**
 * The CSP harness page: a Package-like mount that renders the shared fixtures under the Package
 * frame's exact CSP and reports what happened on `window.cspHarness`.
 */
import { adoptPackageStyles } from "@cloudless/package-ui-sdk";

import { renderFixtures } from "../src/render-fixtures";
import { CODE_STYLES } from "../src/styles/code";
import { DIAGRAM_STYLES } from "../src/styles/diagrams";

export type Violation = Readonly<{ directive: string; blockedURI: string; sample: string }>;

export type HarnessState = {
  done: boolean;
  error: string | null;
  violations: Violation[];
};

declare global {
  interface Window {
    cspHarness: HarnessState;
  }
}

const state: HarnessState = { done: false, error: null, violations: [] };
window.cspHarness = state;
document.addEventListener("securitypolicyviolation", (event) => {
  state.violations.push({
    directive: event.violatedDirective,
    blockedURI: event.blockedURI,
    sample: event.sample,
  });
});

// The frame runtime defines the theme tokens and `color-scheme` on the document root. The harness
// does the same with a constructed sheet; a `dark` class switches the scheme, as a theme change would.
const tokens = new CSSStyleSheet();
tokens.replaceSync(`
  :root {
    color-scheme: light;
    --cloudless-color-background: light-dark(#ffffff, #15191f);
    --cloudless-color-panel: light-dark(#f4f5f7, #1e232b);
    --cloudless-color-text: light-dark(#1d2430, #e6edf7);
    --cloudless-color-text-muted: light-dark(#5a6475, #a4afbf);
    --cloudless-color-border: light-dark(#d9dfea, #364257);
    --cloudless-color-accent: light-dark(#195bbd, #8ab4ff);
    --cloudless-color-danger: light-dark(#a63838, #ff8f8f);
    --cloudless-color-focus: light-dark(#195bbd, #8ab4ff);
    --cloudless-font-body: system-ui, sans-serif;
    --cloudless-font-mono: ui-monospace, monospace;
    --cloudless-radius-control: 6px;
    --cloudless-radius-panel: 10px;
  }
  :root.dark { color-scheme: dark; }
`);
document.adoptedStyleSheets = [...document.adoptedStyleSheets, tokens];

async function run(): Promise<void> {
  const host = document.getElementById("mount");
  if (host === null) throw new Error("The harness page has no mount element.");
  const root = host.attachShadow({ mode: "open" });
  adoptPackageStyles(root, CODE_STYLES + DIAGRAM_STYLES);
  await renderFixtures(root);
}

run()
  .catch((error: unknown) => {
    state.error = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  })
  .finally(() => {
    state.done = true;
  });
