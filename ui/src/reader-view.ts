// Ported from mdhere@790e6b0:src/lib/components/ReaderPane.svelte to plain DOM code.
/**
 * The reader: one file at a time, read through `ReaderSource`.
 *
 * Markdown is rendered by the copied MD Here renderer and sanitized, then split into collapsible
 * heading sections, with front matter as a "Document details" disclosure. Code is highlighted,
 * diagrams drawn and images loaded after the document is shown, so a slow image or diagram never
 * holds the text back. Other text files show as plain text, and images show as themselves.
 *
 * Each `open` takes a generation number, so the latest one wins: an earlier read that answers late
 * is dropped. Scroll positions are remembered per document for the mount; collapsed headings and
 * the front-matter disclosure go through `ReaderMemory`.
 *
 * Heading ids are applied after sanitizing, so each is the heading's address fragment. Relative
 * and fragment links go to `onOpenLink`, internal `cloudless:` links to `onInternalLink` through
 * the SDK's `activateInternalLinkAnchors`, and with `onCopyHeading` every heading has a copy-link
 * button. A heading opened or revealed by address stays revealed when remembered state arrives.
 */
import {
  INLINE_COPY_HOST_CLASS,
  activateInternalLinkAnchors,
  createCopySuccessIndicator,
  createInlineCopyLink,
  describePackageError,
  isAbortError,
  isInternalLinkHref,
  packageErrorCode,
  type InlineCopyResult,
} from "@cloudless/package-ui-sdk";

import { diagramRenderer } from "./diagrams";
import { highlight as highlightCode } from "./highlight";
import type { ReaderMemory } from "./reader-memory";
import { MarkdownRenderer, applyHeadingIds } from "./reader/renderer";
import {
  SECTION_SELECTOR,
  SECTION_TOGGLE_SELECTOR,
  isSectionCollapsed,
  revealAncestors,
  sectionHeading,
  sectionize,
  setSectionCollapsed,
} from "./reader/sections";
import type { FrontMatter, FrontMatterEntry, FrontMatterScalar, FrontMatterValue } from "./reader/types";
import type { DocumentKind, ReaderSource } from "./source";

/** Why a read failed, as the person reads it. The code itself shows beneath. */
const FAILURES: Readonly<Record<string, string>> = {
  "markdown-artifacts.too_large": "This file is too large to show. The reader shows text files up to 10 MB and images up to 180 KB.",
  "markdown-artifacts.not_text": "This file is not UTF-8 text, so it cannot be shown.",
  "markdown-artifacts.not_found": "This file is not in the folder any more. It may have been moved or removed.",
  "markdown-artifacts.outside_root": "This file is outside the mapped folder, so it is not shown.",
  "markdown-artifacts.root_unavailable": "The mapped folder is missing or cannot be read.",
  "markdown-artifacts.root_not_set": "No folder is mapped.",
};

/** How an `open` ended. */
export type OpenOutcome = "shown" | "failed" | "superseded";

export type OpenOptions = Readonly<{
  /** A heading or element id to scroll to, expanding the sections around it. */
  fragment?: string;
  /** Cancels the read. A later `open` cancels it too. */
  signal?: AbortSignal;
  /**
   * Re-read the file already shown and keep its scroll position, as a refresh does. The current
   * content stays until the new content replaces it.
   */
  preserve?: boolean;
}>;

export type ReaderViewOptions = Readonly<{
  source: Pick<ReaderSource, "read" | "asset">;
  memory: ReaderMemory;
  /** The kind of a listed file, or `undefined` when the mapped folder lists no such file. */
  lookup(path: string): DocumentKind | undefined;
  /**
   * A relative link to a listed file, or a fragment link within the shown one, was activated. The
   * caller follows it: through the Shell, or by opening or revealing it here.
   */
  onOpenLink(path: string, fragment: string | undefined): void;
  /** An internal `cloudless:` link was activated. Without this, such links do nothing. */
  onInternalLink?(href: string): void;
  /** Copies the link to a heading. Without this, headings have no copy-link button. */
  onCopyHeading?(path: string, heading: Readonly<{ id: string; text: string }>): InlineCopyResult | Promise<InlineCopyResult>;
  /** Substitutes for tests. */
  highlight?: typeof highlightCode;
  diagrams?: Readonly<{ render(article: HTMLElement): Promise<void> }>;
}>;

export type ReaderView = Readonly<{
  /** The view: a toolbar and a scrolling page. */
  element: HTMLElement;
  /**
   * Reads `path` and shows it as `kind`. Resolves once the file, or the reason it cannot be shown,
   * is in the view: highlighting, diagrams and images may still be arriving (see `settled`).
   */
  open(path: string, kind: DocumentKind, options?: OpenOptions): Promise<OpenOutcome>;
  /** The file shown or being opened, or null. */
  current(): Readonly<{ path: string; kind: DocumentKind }> | null;
  /** Scrolls to the element with id `fragment`, expanding collapsed sections around it. */
  reveal(fragment: string): boolean;
  /** Whether the shown document has a heading with id `fragment`. */
  hasFragment(fragment: string): boolean;
  collapseAll(): void;
  expandAll(): void;
  /** Applies the memory again, after a remembered state arrives. */
  applyMemory(): void;
  /** Resolves when the shown file's code, diagrams and images have finished. */
  settled(): Promise<void>;
  dispose(): void;
}>;

/** Renderers are stateless between documents, so one serves every view. */
let sharedRenderer: MarkdownRenderer | undefined;

export function createReaderView(options: ReaderViewOptions): ReaderView {
  const highlight = options.highlight ?? highlightCode;
  const diagrams = options.diagrams ?? diagramRenderer;
  const memory = options.memory;

  const element = document.createElement("section");
  element.className = "reader-view";

  const toolbar = document.createElement("header");
  toolbar.className = "reader-toolbar";
  const titles = document.createElement("div");
  titles.className = "reader-titles";
  const title = document.createElement("h1");
  title.className = "reader-title";
  const pathLine = document.createElement("p");
  pathLine.className = "cloudless-help document-path";
  const status = document.createElement("p");
  status.className = "cloudless-help reader-status";
  status.setAttribute("role", "status");
  titles.append(title, pathLine, status);
  const actions = document.createElement("div");
  actions.className = "reader-actions";
  const button = (label: string, run: () => void): HTMLButtonElement => {
    const control = document.createElement("button");
    control.type = "button";
    control.className = "cloudless-control cloudless-control--secondary reader-action";
    control.textContent = label;
    control.addEventListener("click", run);
    return control;
  };
  const collapseButton = button("Collapse all", () => view.collapseAll());
  const expandButton = button("Expand all", () => view.expandAll());
  actions.append(collapseButton, expandButton);
  actions.hidden = true;
  toolbar.append(titles, actions);

  const scroller = document.createElement("div");
  scroller.className = "reader-scroll";
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", "Document");
  element.append(toolbar, scroller);

  let generation = 0;
  let controller: AbortController | undefined;
  let shown: { path: string; kind: DocumentKind } | null = null;
  let article: HTMLElement | null = null;
  let frontMatter: HTMLDetailsElement | null = null;
  let enhancing: Promise<void> = Promise.resolve();
  let disposed = false;
  /** Removes the internal-link listeners of the shown article. */
  let releaseAnchors = (): void => undefined;
  /** The heading the shown document was opened or last revealed at; it stays revealed. */
  let pinned: string | undefined;
  const copySuccess = createCopySuccessIndicator();
  /** Scroll positions by document path, for this mount. */
  const positions = new Map<string, number>();

  const onScroll = (): void => {
    if (shown !== null) positions.set(shown.path, scroller.scrollTop);
  };

  const paragraph = (text: string, className: string): HTMLParagraphElement => {
    const node = document.createElement("p");
    node.className = className;
    node.textContent = text;
    return node;
  };

  const sections = (): HTMLElement[] =>
    article === null ? [] : [...article.querySelectorAll<HTMLElement>(SECTION_SELECTOR)];

  /** Saves which headings are collapsed in the shown document. */
  const rememberCollapsed = (): void => {
    if (shown === null || article === null) return;
    const ids = sections()
      .filter(isSectionCollapsed)
      .map((section) => sectionHeading(section)?.id ?? "")
      .filter((id) => id !== "");
    memory.setCollapsed(shown.path, ids);
  };

  const applyCollapsed = (): void => {
    if (shown === null) return;
    const collapsed = memory.collapsed(shown.path);
    for (const section of sections()) {
      const id = sectionHeading(section)?.id;
      setSectionCollapsed(section, id !== undefined && id !== "" && collapsed.has(id));
    }
  };

  const setAllCollapsed = (collapsed: boolean): void => {
    for (const section of sections()) setSectionCollapsed(section, collapsed);
    rememberCollapsed();
  };

  const unavailable = (alternative: string): HTMLSpanElement => {
    const placeholder = document.createElement("span");
    placeholder.className = "image-unavailable";
    placeholder.dataset.imageUnavailable = "true";
    placeholder.setAttribute("role", "img");
    placeholder.setAttribute("aria-label", `Image unavailable: ${alternative}`);
    placeholder.textContent = `Image unavailable: ${alternative}`;
    return placeholder;
  };

  const isCurrent = (expected: number): boolean => !disposed && expected === generation;

  const loadImage = async (image: HTMLImageElement, expected: number, signal: AbortSignal): Promise<void> => {
    const path = image.dataset.assetPath ?? "";
    const alternative = image.alt || "Image";
    if (options.lookup(path) !== "image") {
      image.replaceWith(unavailable(alternative));
      return;
    }
    image.classList.add("image-loading");
    image.setAttribute("aria-busy", "true");
    try {
      const url = await options.source.asset(path, signal);
      if (!isCurrent(expected) || !image.isConnected) return;
      image.src = url;
      image.classList.remove("image-loading");
      image.removeAttribute("aria-busy");
    } catch (error) {
      if (!isCurrent(expected) || isAbortError(error) || !image.isConnected) return;
      image.replaceWith(unavailable(alternative));
    }
  };

  const highlightBlock = async (block: HTMLElement, expected: number): Promise<void> => {
    const highlighted = await highlight(block.textContent ?? "", block.dataset.highlight ?? "text");
    if (highlighted === null || !isCurrent(expected) || !block.isConnected) return;
    block.replaceWith(highlighted);
  };

  /** Restores the scroll position the reader wants, unless the person has scrolled since. */
  const placeScroll = (target: number | undefined, fragment: string | undefined, expected: number): (() => void) => {
    if (fragment !== undefined && view.reveal(fragment)) {
      return () => {
        if (isCurrent(expected)) view.reveal(fragment);
      };
    }
    const wanted = target ?? 0;
    scroller.scrollTop = wanted;
    const placed = scroller.scrollTop;
    // Images and diagrams make the page longer: place it again, if nobody moved it meanwhile.
    return () => {
      if (isCurrent(expected) && scroller.scrollTop === placed) scroller.scrollTop = wanted;
    };
  };

  const enhance = async (page: HTMLElement, expected: number, signal: AbortSignal): Promise<void> => {
    const tasks: Promise<unknown>[] = [];
    for (const block of page.querySelectorAll<HTMLElement>("pre[data-highlight]")) tasks.push(highlightBlock(block, expected));
    for (const image of page.querySelectorAll<HTMLImageElement>("img[data-asset-path]")) {
      tasks.push(loadImage(image, expected, signal));
    }
    if (article !== null) tasks.push(diagrams.render(article));
    await Promise.allSettled(tasks);
  };

  /** Gives every heading a copy-link button, when the caller can copy. */
  const copyButtons = (content: HTMLElement, path: string): void => {
    const copy = options.onCopyHeading;
    if (copy === undefined) return;
    for (const heading of content.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]")) {
      const id = heading.id;
      const text = (heading.textContent ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
      heading.classList.add(INLINE_COPY_HOST_CLASS);
      heading.append(createInlineCopyLink({
        label: `Copy link to heading ${text || id}`,
        title: "Copy link to this heading",
        indicator: copySuccess,
        key: `${path}#${id}`,
        copy: () => copy(path, { id, text: text || id }),
      }));
    }
  };

  const findHeading = (fragment: string): HTMLElement | undefined =>
    article === null ? undefined : [...article.querySelectorAll<HTMLElement>("[id]")].find((candidate) => candidate.id === fragment);

  const linkTargets = (content: HTMLElement, path: string): void => {
    for (const link of content.querySelectorAll<HTMLAnchorElement>("a[data-path]")) {
      const target = link.dataset.path ?? "";
      if (target === path || options.lookup(target) !== undefined) continue;
      // The folder lists no such file: the link stays as text that says why it goes nowhere.
      link.removeAttribute("href");
      delete link.dataset.path;
      delete link.dataset.fragment;
      link.dataset.missing = "true";
      link.title = `${target} is not in this folder`;
    }
  };

  /** A rendered page, and its article and front matter when it is Markdown. */
  type Page = { page: HTMLElement; content: HTMLElement | null; details: HTMLDetailsElement | null };

  const markdownPage = (text: string, path: string): Page => {
    sharedRenderer ??= MarkdownRenderer.create();
    const rendered = sharedRenderer.render(text, path);
    const page = document.createElement("div");
    page.className = "reader-page";
    const content = document.createElement("article");
    content.className = "reader-content";
    // Sanitized Markdown is the only HTML string admitted to the reader DOM.
    content.innerHTML = rendered.html;
    applyHeadingIds(content);
    sectionize(content);
    linkTargets(content, path);
    copyButtons(content, path);
    const details = rendered.frontMatter === undefined ? null : frontMatterElement(rendered.frontMatter, memory);
    if (details !== null) page.append(details);
    if (text.trim() === "") content.append(paragraph("This file is empty.", "reader-empty"));
    page.append(content);
    return { page, content, details };
  };

  const plain = (page: HTMLElement): Page => ({ page, content: null, details: null });

  const textPage = (text: string): HTMLElement => {
    const page = document.createElement("div");
    page.className = "reader-page";
    if (text === "") {
      page.append(paragraph("This file is empty.", "reader-empty"));
      return page;
    }
    const pre = document.createElement("pre");
    pre.className = "plain-text";
    const code = document.createElement("code");
    code.textContent = text;
    pre.append(code);
    page.append(pre);
    return page;
  };

  const imagePage = (url: string, path: string): HTMLElement => {
    const page = document.createElement("div");
    page.className = "reader-page reader-image-page";
    const image = document.createElement("img");
    image.className = "reader-image";
    image.alt = path.slice(path.lastIndexOf("/") + 1);
    image.src = url;
    page.append(image);
    return page;
  };

  const failurePage = (error: unknown): HTMLElement => {
    const page = document.createElement("div");
    page.className = "reader-page reader-failure";
    page.setAttribute("role", "alert");
    const code = packageErrorCode(error);
    page.append(paragraph((code !== null ? FAILURES[code] : undefined) ?? "This file cannot be shown.", "error-message"));
    page.append(paragraph(describePackageError(error), "cloudless-help error"));
    return page;
  };

  const view: ReaderView = {
    element,

    async open(path, kind, openOptions = {}) {
      if (disposed) return "superseded";
      const expected = ++generation;
      controller?.abort();
      const own = new AbortController();
      controller = own;
      const outer = openOptions.signal;
      if (outer?.aborted === true) own.abort();
      else outer?.addEventListener("abort", () => own.abort(), { once: true });

      const preserve = openOptions.preserve === true && shown?.path === path && shown.kind === kind;
      const keptScroll = preserve ? scroller.scrollTop : undefined;
      shown = { path, kind };
      title.textContent = path.slice(path.lastIndexOf("/") + 1);
      pathLine.textContent = path;
      status.textContent = "Loading…";
      element.setAttribute("aria-busy", "true");
      if (!preserve) {
        actions.hidden = true;
        article = null;
        frontMatter = null;
        releaseAnchors();
        scroller.replaceChildren();
      }
      pinned = openOptions.fragment;
      copySuccess.cancel();

      let shownPage: Page;
      let outcome: OpenOutcome = "shown";
      try {
        if (kind === "image") {
          shownPage = plain(imagePage(await options.source.asset(path, own.signal), path));
        } else {
          const file = await options.source.read(path, own.signal);
          if (!isCurrent(expected)) return "superseded";
          shownPage = kind === "markdown" ? markdownPage(file.text, path) : plain(textPage(file.text));
        }
      } catch (error) {
        if (!isCurrent(expected) || isAbortError(error)) return "superseded";
        shownPage = plain(failurePage(error));
        outcome = "failed";
      }
      if (!isCurrent(expected)) return "superseded";

      const { page } = shownPage;
      article = shownPage.content;
      frontMatter = shownPage.details;
      if (article !== null) applyCollapsed();
      releaseAnchors();
      scroller.replaceChildren(page);
      // Internal links are activated only once the sanitized article is in place.
      releaseAnchors = article === null ? () => undefined : activateInternalLinkAnchors(article, (href) => options.onInternalLink?.(href));
      actions.hidden = sections().length === 0;
      status.textContent = "";
      element.removeAttribute("aria-busy");
      const again = placeScroll(keptScroll ?? positions.get(path), openOptions.fragment, expected);
      enhancing = enhance(page, expected, own.signal).then(again);
      return outcome;
    },

    current() {
      return shown === null ? null : { ...shown };
    },

    reveal(fragment) {
      const target = findHeading(fragment);
      if (target === undefined) return false;
      pinned = fragment;
      const collapsedBefore = sections().filter(isSectionCollapsed).length;
      revealAncestors(target);
      if (sections().filter(isSectionCollapsed).length !== collapsedBefore) rememberCollapsed();
      target.focus();
      target.scrollIntoView?.({ block: "start" });
      return true;
    },

    hasFragment(fragment) {
      return findHeading(fragment) !== undefined;
    },

    collapseAll() {
      setAllCollapsed(true);
    },

    expandAll() {
      setAllCollapsed(false);
    },

    applyMemory() {
      if (article !== null) {
        applyCollapsed();
        // A heading reached by its address stays in view over a remembered collapse.
        const target = pinned === undefined ? undefined : findHeading(pinned);
        if (target !== undefined) {
          revealAncestors(target);
          rememberCollapsed();
        }
      }
      if (frontMatter !== null) frontMatter.open = memory.frontMatterOpen();
    },

    settled() {
      return enhancing;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      controller?.abort();
      releaseAnchors();
      copySuccess.dispose();
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("click", onClick);
      scroller.removeEventListener("error", onImageError, true);
      element.remove();
    },
  };

  function onClick(event: MouseEvent): void {
    const target = event.target as Element | null;
    const link = target?.closest<HTMLAnchorElement>("a");
    if (link !== null && link !== undefined) {
      const href = link.getAttribute("href");
      const path = link.dataset.path;
      if (path !== undefined) {
        event.preventDefault();
        options.onOpenLink(path, link.dataset.fragment);
      } else if (href !== null && isInternalLinkHref(href)) {
        // `activateInternalLinkAnchors` follows it; this only keeps the frame from navigating.
        event.preventDefault();
      } else if (href === null) {
        event.preventDefault();
      }
      return;
    }
    if (target?.closest("button, summary, input") != null) return;
    const heading = target?.closest(SECTION_TOGGLE_SELECTOR);
    const section = heading?.parentElement;
    if (heading == null || section == null || !section.matches(SECTION_SELECTOR)) return;
    setSectionCollapsed(section, !isSectionCollapsed(section));
    rememberCollapsed();
  }

  function onImageError(event: Event): void {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !image.hasAttribute("src")) return;
    image.replaceWith(unavailable(image.alt || "Image"));
  }

  scroller.addEventListener("scroll", onScroll, { passive: true });
  scroller.addEventListener("click", onClick);
  scroller.addEventListener("error", onImageError, true);
  return view;
}

function frontMatterElement(frontMatter: FrontMatter, memory: ReaderMemory): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "front-matter";
  details.open = memory.frontMatterOpen();

  const summary = document.createElement("summary");
  summary.className = "front-matter-summary";
  summary.textContent = frontMatter.kind === "metadata" ? "Document details" : "Front matter warning";
  details.append(summary);

  if (frontMatter.kind === "metadata") {
    if (frontMatter.tagChips.length > 0) details.append(tagChipsElement(frontMatter.tagChips));
    details.append(fieldsElement(frontMatter.entries, "front-matter-fields"));
  } else {
    details.classList.add("front-matter--warning");
    details.append(warningElement(frontMatter.source, frontMatter.omittedCharacters));
  }

  details.addEventListener("toggle", () => {
    if (details.open !== memory.frontMatterOpen()) memory.setFrontMatterOpen(details.open);
  });
  return details;
}

function tagChipsElement(chips: FrontMatterScalar[]): HTMLDivElement {
  const tags = document.createElement("div");
  tags.className = "front-matter-tags";
  tags.setAttribute("aria-label", "Tags");
  for (const chip of chips) {
    const tag = document.createElement("span");
    tag.className = "front-matter-tag";
    tag.textContent = scalarText(chip);
    tags.append(tag);
  }
  return tags;
}

function fieldsElement(entries: FrontMatterEntry[], className: string): HTMLDListElement {
  const fields = document.createElement("dl");
  fields.className = className;
  for (const entry of entries) {
    const field = document.createElement("div");
    field.className = "front-matter-field";
    const key = document.createElement("dt");
    key.className = "front-matter-key";
    key.textContent = entry.key;
    const value = document.createElement("dd");
    value.className = "front-matter-value";
    value.append(valueElement(entry.value));
    field.append(key, value);
    fields.append(field);
  }
  return fields;
}

function valueElement(value: FrontMatterValue): HTMLElement {
  if (value.kind === "scalar") {
    const scalar = document.createElement("span");
    scalar.textContent = scalarText(value.value);
    return scalar;
  }
  if (value.kind === "sequence") {
    const list = document.createElement("ul");
    list.className = "front-matter-list";
    for (const item of value.items) {
      const listItem = document.createElement("li");
      listItem.append(valueElement(item));
      list.append(listItem);
    }
    return list;
  }
  return fieldsElement(value.entries, "front-matter-map");
}

function warningElement(source: string, omittedCharacters?: number): HTMLDivElement {
  const warning = document.createElement("div");
  warning.className = "front-matter-warning";
  warning.setAttribute("role", "alert");
  const message = document.createElement("p");
  message.textContent = "This document has invalid or unsupported front matter.";
  const code = document.createElement("pre");
  code.textContent = source;
  warning.append(message, code);
  if (omittedCharacters) {
    const omitted = document.createElement("p");
    omitted.textContent = `${omittedCharacters} characters omitted.`;
    warning.append(omitted);
  }
  return warning;
}

function scalarText(value: FrontMatterScalar): string {
  return value === null ? "null" : String(value);
}
