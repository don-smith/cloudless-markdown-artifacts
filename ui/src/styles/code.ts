import { SHIKI_VARIABLES } from "../highlight";

/**
 * Highlighted code: the `--shiki-*` variables, defined from Cloudless tokens or `light-dark()`
 * pairs, and one rule per `shk-<n>` class that `highlight.ts` emits.
 *
 * The frame runtime sets `color-scheme` with the theme tokens, so `light-dark()` follows a theme
 * switch without a re-render. The syntax palette is MD Here's light and dark reader palette.
 */
export const CODE_STYLES = `
  .shiki {
    --shiki-foreground: var(--cloudless-color-text);
    --shiki-background: var(--cloudless-color-panel);
    --shiki-token-comment: var(--cloudless-color-text-muted);
    --shiki-token-constant: light-dark(#174f88, #a9c7ff);
    --shiki-token-string: light-dark(#33653d, #9edca5);
    --shiki-token-string-expression: light-dark(#77518d, #d9b8ff);
    --shiki-token-keyword: light-dark(#9f3538, #ffb4ab);
    --shiki-token-parameter: light-dark(#664783, #d9b8ff);
    --shiki-token-function: light-dark(#664783, #b8caff);
    --shiki-token-punctuation: var(--cloudless-color-text-muted);
    --shiki-token-link: light-dark(#185b9d, #a9c7ff);
    --shiki-token-changed: light-dark(#86630c, #f0c979);
    --shiki-token-deleted: light-dark(#a13b3b, #ffb4ab);
    --shiki-token-inserted: light-dark(#27623b, #9edca5);
    margin: 0;
    padding: .75rem 1rem;
    overflow-x: auto;
    border: 1px solid var(--cloudless-color-border);
    border-radius: var(--cloudless-radius-control);
    background: var(--shiki-background);
    color: var(--shiki-foreground);
    font-family: var(--cloudless-font-mono);
    font-size: .875rem;
    line-height: 1.5;
    tab-size: 2;
  }
  .shiki code { font-family: inherit; white-space: pre; }
${SHIKI_VARIABLES.map((variable, index) => `  .shk-${index} { color: var(${variable}); }`).join("\n")}
  .shk-i { font-style: italic; }
  .shk-b { font-weight: 700; }
  .shk-u { text-decoration: underline; }
  .shk-s { text-decoration: line-through; }
  .shk-u.shk-s { text-decoration: underline line-through; }
`;
