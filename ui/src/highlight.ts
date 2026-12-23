/**
 * Shiki code highlighting that renders class-named spans, never inline styles.
 *
 * The Package frame's `style-src` refuses `style` attributes, so each token's colour, which the
 * CSS-variables theme reports as `var(--shiki-…)`, becomes a `shk-<n>` class. The code stylesheet
 * (`styles/code.ts`) maps each class back to its variable and defines the variables from Cloudless
 * tokens, so a theme change restyles code without a re-render.
 *
 * Shiki itself loads on the first call, through dynamic `import()`, with the JavaScript regex
 * engine, so no WebAssembly is compiled.
 */
import type { HighlighterCore, ThemedToken } from "shiki/core";

/** The fence languages this reader highlights, by Shiki id. Aliases such as `ts` resolve too. */
export const HIGHLIGHT_LANGUAGES = Object.freeze([
  "text",
  "bash",
  "css",
  "html",
  "javascript",
  "json",
  "markdown",
  "rust",
  "typescript",
  "yaml",
  "toml",
  "diff",
] as const);

/** Every variable the CSS-variables theme emits, in class-number order. */
export const SHIKI_VARIABLES = Object.freeze([
  "--shiki-foreground",
  "--shiki-background",
  "--shiki-token-comment",
  "--shiki-token-constant",
  "--shiki-token-string",
  "--shiki-token-string-expression",
  "--shiki-token-keyword",
  "--shiki-token-parameter",
  "--shiki-token-function",
  "--shiki-token-punctuation",
  "--shiki-token-link",
  "--shiki-token-changed",
  "--shiki-token-deleted",
  "--shiki-token-inserted",
] as const);

const TOKEN_CLASSES: ReadonlyMap<string, string> = new Map(
  SHIKI_VARIABLES.map((variable, index) => [`var(${variable})`, `shk-${index}`]),
);

// Shiki's FontStyle bits.
const FONT_STYLE_CLASSES: ReadonlyArray<readonly [number, string]> = [
  [1, "shk-i"],
  [2, "shk-b"],
  [4, "shk-u"],
  [8, "shk-s"],
];

/** The `shk-<n>` class for a theme colour, or `undefined` for a colour the theme never emits. */
export function tokenClass(color: string | undefined): string | undefined {
  return color === undefined ? undefined : TOKEN_CLASSES.get(color.trim().toLowerCase());
}

function tokenClasses(token: ThemedToken): string[] {
  const classes: string[] = [];
  const colour = tokenClass(token.color);
  if (colour !== undefined) classes.push(colour);
  const fontStyle = token.fontStyle ?? 0;
  for (const [bit, name] of FONT_STYLE_CLASSES) if (fontStyle > 0 && (fontStyle & bit) !== 0) classes.push(name);
  return classes;
}

let highlighter: Promise<HighlighterCore> | undefined;

function loadHighlighter(): Promise<HighlighterCore> {
  highlighter ??= (async () => {
    const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ]);
    return createHighlighterCore({
      themes: [createCssVariablesTheme({ name: "cloudless" })],
      langs: [
        import("shiki/langs/bash.mjs"),
        import("shiki/langs/css.mjs"),
        import("shiki/langs/html.mjs"),
        import("shiki/langs/javascript.mjs"),
        import("shiki/langs/json.mjs"),
        import("shiki/langs/markdown.mjs"),
        import("shiki/langs/rust.mjs"),
        import("shiki/langs/typescript.mjs"),
        import("shiki/langs/yaml.mjs"),
        import("shiki/langs/toml.mjs"),
        import("shiki/langs/diff.mjs"),
      ],
      engine: createJavaScriptRegexEngine(),
    });
  })();
  // A failed load may be retried by a later call.
  highlighter.catch(() => {
    highlighter = undefined;
  });
  return highlighter;
}

const PLAIN_LANGUAGES = new Set(["text", "txt", "plain", "plaintext"]);

/**
 * Highlights `code` as `lang` into a detached `<pre class="shiki"><code>` with one `span` per
 * token. Returns `null` for a language this reader does not highlight, so the caller shows a
 * plain fence.
 */
export async function highlight(code: string, lang: string): Promise<HTMLPreElement | null> {
  const language = lang.trim().toLowerCase();
  if (language === "") return null;
  const shiki = await loadHighlighter();
  const resolved = PLAIN_LANGUAGES.has(language) ? "text" : language;
  if (resolved !== "text" && !shiki.getLoadedLanguages().includes(resolved)) return null;

  const { tokens } = shiki.codeToTokens(code, { lang: resolved, theme: "cloudless" });
  const pre = document.createElement("pre");
  pre.className = "shiki";
  pre.dataset.language = resolved;
  const block = document.createElement("code");
  tokens.forEach((line, index) => {
    if (index > 0) block.append("\n");
    const row = document.createElement("span");
    row.className = "line";
    for (const token of line) {
      const span = document.createElement("span");
      const classes = tokenClasses(token);
      if (classes.length > 0) span.className = classes.join(" ");
      span.textContent = token.content;
      row.append(span);
    }
    block.append(row);
  });
  pre.append(block);
  return pre;
}
