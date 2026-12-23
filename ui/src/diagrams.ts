// Adapted from mdhere@790e6b0:src/lib/markdown/mermaid.ts
/**
 * Mermaid diagrams under the Package frame's CSP.
 *
 * The frame's `style-src` refuses `<style>` elements and `style` attributes. Mermaid writes both
 * while it lays a diagram out, so it renders inside `withoutInlineStyles`, which turns them into
 * CSSOM. Its SVG result is never inserted as markup: it is parsed inertly with `DOMParser`, its
 * `<style>` is removed, each `style` attribute's declarations are moved onto the element through
 * CSSOM, and the result is imported. The diagrams stylesheet (`styles/diagrams.ts`) restyles Mermaid's classes with
 * Cloudless tokens, so colours follow the theme without a re-render.
 *
 * Mermaid itself loads on the first diagram, through dynamic `import()`.
 */

import { detachStyles, reattachStyles, withoutInlineStyles } from "./inline-styles";
import { DIAGRAM_STYLES } from "./styles/diagrams";

/** The element a renderer leaves for each Mermaid fence: `<pre data-diagram="mermaid">source</pre>`. */
export const DIAGRAM_PLACEHOLDER_SELECTOR = 'pre[data-diagram="mermaid"]';

export const DOCUMENT_STYLE_REFUSAL = "Document-controlled Mermaid styles are not supported.";

export interface MermaidConfiguration {
  startOnLoad: false;
  securityLevel: "strict";
  theme: "base";
  htmlLabels: false;
  flowchart: { htmlLabels: false };
  fontFamily: string;
  secure: string[];
}

/** The part of Mermaid this module uses; tests substitute it. */
export interface MermaidApi {
  initialize(config: MermaidConfiguration): void;
  parse(source: string): Promise<unknown>;
  render(
    id: string,
    source: string,
    container: HTMLElement,
  ): Promise<{ svg: string; bindFunctions?: (element: Element) => void }>;
}

const defaultSecureKeys = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges"];

const protectedVisualKeys = ["theme", "themeVariables", "themeCSS", "darkMode", "fontFamily", "htmlLabels", "flowchart"];

/**
 * Mermaid's configuration. Colours are not configured: the diagrams stylesheet supplies them. The
 * font family is the one the stylesheet will show, so Mermaid measures labels in it.
 */
export function mermaidConfig(fontFamily: string): MermaidConfiguration {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    // SVG text labels, not HTML in `foreignObject`, so labels carry no inline styles.
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    fontFamily,
    secure: [...defaultSecureKeys, ...protectedVisualKeys],
  };
}

async function loadMermaid(): Promise<MermaidApi> {
  const { default: mermaid } = await import("mermaid");
  return mermaid as unknown as MermaidApi;
}

/** Where Mermaid lays a diagram out before it is imported: the frame document's own body. */
export type RenderHost = () => HTMLElement;

function documentBody(): HTMLElement {
  return document.body;
}

export class DiagramRenderer {
  private nextDiagramId = 0;
  private queue: Promise<void> = Promise.resolve();
  private api: Promise<MermaidApi> | undefined;

  constructor(
    private readonly loadApi: () => Promise<MermaidApi> = loadMermaid,
    private readonly host: RenderHost = documentBody,
  ) {}

  /**
   * Replaces each Mermaid placeholder under `article` with its diagram, or keeps the source and
   * adds a visible reason. Renders run one at a time, in call order.
   */
  render(article: ParentNode & Node): Promise<void> {
    const job = this.queue.then(() => this.renderArticle(article));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private loaded(): Promise<MermaidApi> {
    this.api ??= this.loadApi();
    this.api.catch(() => {
      this.api = undefined;
    });
    return this.api;
  }

  private async renderArticle(article: ParentNode & Node): Promise<void> {
    const placeholders = [...article.querySelectorAll<HTMLElement>(DIAGRAM_PLACEHOLDER_SELECTOR)];
    if (placeholders.length === 0) return;
    let api: MermaidApi;
    try {
      api = await this.loaded();
    } catch (reason) {
      for (const placeholder of placeholders) appendError(article, placeholder, errorMessage(reason));
      return;
    }
    api.initialize(mermaidConfig(bodyFont(this.host())));
    for (const placeholder of placeholders) {
      await this.renderPlaceholder(api, article, placeholder);
    }
  }

  private async renderPlaceholder(api: MermaidApi, article: ParentNode & Node, placeholder: HTMLElement): Promise<void> {
    const source = placeholder.textContent ?? "";
    if (hasDocumentStyleOverride(source)) {
      appendError(article, placeholder, DOCUMENT_STYLE_REFUSAL);
      return;
    }
    try {
      await api.parse(source);
      if (!isCurrentPlaceholder(article, placeholder)) return;

      // Mermaid's renderers find their generated ids through `document`, not a ShadowRoot, so it
      // lays out in the frame document's body, hidden, and the result is imported afterwards.
      // It carries the diagram class, and the document adopts the diagrams stylesheet meanwhile,
      // so Mermaid measures labels with the fonts and sizes they are shown with.
      const renderContainer = document.createElement("div");
      renderContainer.className = "mermaid-diagram";
      renderContainer.setAttribute("aria-hidden", "true");
      renderContainer.style.setProperty("position", "absolute");
      renderContainer.style.setProperty("inset-block-start", "0");
      renderContainer.style.setProperty("inset-inline-start", "-100000px");
      renderContainer.style.setProperty("visibility", "hidden");
      renderContainer.style.setProperty("pointer-events", "none");
      const host = this.host();
      const releaseStyles = adoptMeasuringStyles(host.ownerDocument);
      host.append(renderContainer);
      try {
        const id = `markdown-artifacts-mermaid-${++this.nextDiagramId}`;
        const result = await withoutInlineStyles(() => api.render(id, source, renderContainer));
        if (!isCurrentPlaceholder(article, placeholder)) return;

        const svg = importSvg(result.svg);
        if (svg === null) throw new Error("Mermaid did not produce an SVG diagram.");
        const diagram = document.createElement("div");
        diagram.className = "mermaid-diagram";
        diagram.append(svg);
        placeholder.replaceWith(diagram);
        result.bindFunctions?.(diagram);
      } finally {
        renderContainer.remove();
        releaseStyles();
      }
    } catch (reason) {
      appendError(article, placeholder, errorMessage(reason));
    }
  }
}

/**
 * Turns Mermaid's SVG markup into an element of `target` with no `<style>` element and no
 * `style` attribute: inline declarations are applied through CSSOM instead. Returns `null` when
 * the markup is not an SVG document.
 */
export function importSvg(markup: string, target: Document = document): SVGSVGElement | null {
  const parsed = new DOMParser().parseFromString(markup, "image/svg+xml");
  const root = parsed.documentElement;
  if (root === null || root.localName !== "svg" || parsed.getElementsByTagName("parsererror").length > 0) return null;

  const detached = detachStyles([root]);
  const imported = target.importNode(root, true) as unknown as SVGSVGElement;
  reattachStyles([imported], detached);
  return imported;
}

/** True when Mermaid source would restyle the diagram itself, which the theme must own. */
export function hasDocumentStyleOverride(source: string): boolean {
  let statementStart = true;
  let inQuotedText = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotedText) {
      if (character === "\\") index += 1;
      else if (character === '"') inQuotedText = false;
      continue;
    }
    if (character === '"') {
      inQuotedText = true;
      continue;
    }
    if (character === "%" && source[index + 1] === "%") {
      const newline = source.indexOf("\n", index + 2);
      if (newline === -1) return false;
      index = newline - 1;
      continue;
    }
    if (character === "\n" || character === "\r" || character === ";") {
      statementStart = true;
      continue;
    }
    if (!statementStart) continue;
    if (/\s/u.test(character ?? "")) continue;
    if (/^(?:classDef|style|linkStyle|cssClass)\b/iu.test(source.slice(index))) return true;
    statementStart = false;
  }

  return false;
}

let measuringSheet: CSSStyleSheet | undefined;

function adoptMeasuringStyles(target: Document): () => void {
  if (typeof CSSStyleSheet !== "function" || !Array.isArray(target.adoptedStyleSheets)) return () => undefined;
  if (measuringSheet === undefined) {
    measuringSheet = new CSSStyleSheet();
    measuringSheet.replaceSync(DIAGRAM_STYLES);
  }
  const sheet = measuringSheet;
  target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
  return () => {
    target.adoptedStyleSheets = target.adoptedStyleSheets.filter((entry) => entry !== sheet);
  };
}

function bodyFont(host: HTMLElement): string {
  const view = host.ownerDocument.defaultView;
  const font = view?.getComputedStyle(host.ownerDocument.documentElement).getPropertyValue("--cloudless-font-body").trim();
  return font !== undefined && font !== "" ? font : "sans-serif";
}

function appendError(article: ParentNode & Node, placeholder: HTMLElement, text: string): void {
  if (!isCurrentPlaceholder(article, placeholder)) return;
  const message = document.createElement("p");
  message.className = "mermaid-error";
  message.setAttribute("role", "alert");
  message.textContent = text;
  placeholder.after(message);
}

function isCurrentPlaceholder(article: ParentNode & Node, placeholder: HTMLElement): boolean {
  return placeholder.isConnected && article.contains(placeholder);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** The shared renderer: one Mermaid instance per frame, configured before each article. */
export const diagramRenderer = new DiagramRenderer();
