/**
 * Rendering fixtures shared by `csp.test.ts` and the WebKit CSP harness: code in highlighted,
 * unknown and plain-data languages, and the three Mermaid diagram kinds the reader meets most.
 * Not part of the Package bundle.
 */
import { DIAGRAM_PLACEHOLDER_SELECTOR, DiagramRenderer, diagramRenderer } from "./diagrams";
import { highlight } from "./highlight";

export const CODE_FIXTURES = Object.freeze([
  {
    lang: "typescript",
    code: [
      "// A typed greeting.",
      "export function greet(name: string): string {",
      "  const greeting = `Hello, ${name}!`;",
      "  return greeting;",
      "}",
    ].join("\n"),
  },
  {
    lang: "rust",
    code: [
      "/// Counts the Markdown files.",
      "pub fn count(paths: &[&str]) -> usize {",
      '    paths.iter().filter(|p| p.ends_with(".md")).count()',
      "}",
    ].join("\n"),
  },
  { lang: "cobol", code: "DISPLAY 'HELLO'." },
  { lang: "yaml", code: ["title: Reader", "tags:", "  - markdown", "  - artifacts", "draft: false"].join("\n") },
] as const);

export const DIAGRAM_FIXTURES = Object.freeze([
  {
    name: "flowchart",
    source: ["flowchart LR", "  A[Folder] --> B{Markdown?}", "  B -->|yes| C[Reader]", "  B -->|no| D[Plain text]"].join("\n"),
  },
  {
    name: "sequence",
    source: [
      "sequenceDiagram",
      "  participant UI",
      "  participant Backend",
      "  UI->>Backend: document.read",
      "  Backend-->>UI: text",
      "  Note over UI,Backend: one chunk at a time",
    ].join("\n"),
  },
  {
    name: "class",
    source: [
      "classDiagram",
      "  class ReaderSource {",
      "    +root() Root",
      "    +read(path) Document",
      "  }",
      "  class PackageClient",
      "  ReaderSource --> PackageClient : requests",
    ].join("\n"),
  },
] as const);

/**
 * Renders every fixture into a new `<article>` under `root`: highlighted code, or a plain fence for
 * a language without highlighting, then each diagram in place of its placeholder.
 */
export async function renderFixtures(
  root: ShadowRoot,
  renderer: DiagramRenderer = diagramRenderer,
): Promise<HTMLElement> {
  const article = document.createElement("article");
  article.className = "fixtures";
  root.append(article);
  for (const { lang, code } of CODE_FIXTURES) {
    const section = document.createElement("section");
    section.dataset.fixture = lang;
    const highlighted = await highlight(code, lang);
    if (highlighted !== null) section.append(highlighted);
    else {
      const pre = document.createElement("pre");
      pre.className = "plain";
      const block = document.createElement("code");
      block.textContent = code;
      pre.append(block);
      section.append(pre);
    }
    article.append(section);
  }
  for (const { name, source } of DIAGRAM_FIXTURES) {
    const section = document.createElement("section");
    section.dataset.fixture = name;
    const placeholder = document.createElement("pre");
    placeholder.dataset.diagram = "mermaid";
    placeholder.textContent = source;
    section.append(placeholder);
    article.append(section);
  }
  await renderer.render(article);
  if (article.querySelector(DIAGRAM_PLACEHOLDER_SELECTOR) !== null && article.querySelector(".mermaid-error") === null) {
    throw new Error("A diagram placeholder was left unrendered.");
  }
  return article;
}
