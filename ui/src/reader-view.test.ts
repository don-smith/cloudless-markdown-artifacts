// @vitest-environment happy-dom
import { INLINE_COPY_HOST_CLASS, INLINE_COPY_LINK_CLASS } from "@cloudless/package-ui-sdk";
import { createPackageRequestError } from "@cloudless/package-ui-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReaderMemory } from "./reader-memory";
import { createReaderView, type ReaderView, type ReaderViewOptions } from "./reader-view";
import type { DocumentKind, ReaderDocument } from "./source";

const PNG = "data:image/png;base64,iVBORw0KGgo=";

type Files = Record<string, { kind: DocumentKind; text?: string; dataUrl?: string; error?: string }>;

function packageError(code: string) {
  return createPackageRequestError({ packageError: { code, retryable: false } });
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

let views: ReaderView[] = [];

afterEach(() => {
  for (const view of views) view.dispose();
  views = [];
  document.body.replaceChildren();
});

function setup(files: Files, overrides: Partial<ReaderViewOptions> = {}) {
  const memory = overrides.memory ?? new ReaderMemory();
  const onOpenLink = vi.fn();
  const onInternalLink = vi.fn();
  const read = vi.fn(async (path: string, signal?: AbortSignal): Promise<ReaderDocument> => {
    if (signal?.aborted === true) throw abortError();
    const file = files[path];
    if (file === undefined) throw packageError("markdown-artifacts.not_found");
    if (file.error !== undefined) throw packageError(file.error);
    const text = file.text ?? "";
    return { path, text, size: text.length, mtime: 1 };
  });
  const asset = vi.fn(async (path: string): Promise<string> => {
    const file = files[path];
    if (file?.dataUrl === undefined) throw packageError(file?.error ?? "markdown-artifacts.not_found");
    return file.dataUrl;
  });
  const highlight = vi.fn(async (code: string, lang: string) => {
    if (lang !== "typescript") return null;
    const pre = document.createElement("pre");
    pre.className = "shiki";
    pre.textContent = code;
    return pre;
  });
  const diagrams = { render: vi.fn(async () => undefined) };
  const view = createReaderView({
    source: { read, asset },
    memory,
    lookup: (path) => files[path]?.kind,
    onOpenLink,
    onInternalLink,
    highlight,
    diagrams,
    ...overrides,
  });
  views.push(view);
  document.body.append(view.element);
  const page = () => view.element.querySelector<HTMLElement>(".reader-scroll")!;
  const article = () => view.element.querySelector<HTMLElement>("article.reader-content")!;
  const action = (name: string) =>
    [...view.element.querySelectorAll<HTMLButtonElement>(".reader-actions button")].find((b) => b.getAttribute("aria-label") === name)!;
  const section = (id: string) => view.element.querySelector(`#${id}`)!.parentElement!;
  return { view, memory, read, asset, highlight, diagrams, onOpenLink, onInternalLink, page, article, action, section };
}

describe("front matter", () => {
  const files: Files = {
    "notes/plan.md": {
      kind: "markdown",
      text: "---\ntitle: Reading desk\nrank: 7\ntags: [reader, markdown]\nsections:\n  intro: one\n---\n# Plan\n\nBody.",
    },
    "notes/broken.md": { kind: "markdown", text: "---\ntitle: <b>x</b>\nitems: [\n---\n# Broken\n" },
  };

  it("shows fields and tag chips in a collapsed disclosure that remembers being opened", async () => {
    const { view, memory, page } = setup(files);
    expect(await view.open("notes/plan.md", "markdown")).toBe("shown");

    const details = page().querySelector<HTMLDetailsElement>("details.front-matter")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Document details");
    expect([...details.querySelectorAll(".front-matter-tag")].map((tag) => tag.textContent)).toEqual(["reader", "markdown"]);
    const keys = [...details.querySelectorAll(".front-matter-fields > .front-matter-field > dt")].map((key) => key.textContent);
    expect(keys).toEqual(["title", "rank", "tags", "sections"]);
    expect(details.querySelector(".front-matter-map dt")!.textContent).toBe("intro");
    // Front matter is not part of the rendered body.
    expect(page().querySelector("article")!.textContent).not.toContain("Reading desk");

    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    expect(memory.frontMatterOpen()).toBe(true);

    await view.open("notes/broken.md", "markdown");
    await view.open("notes/plan.md", "markdown");
    expect(page().querySelector<HTMLDetailsElement>("details.front-matter")!.open).toBe(true);
  });

  it("shows invalid YAML as a warning with its source", async () => {
    const { view, page } = setup(files);
    await view.open("notes/broken.md", "markdown");

    const details = page().querySelector<HTMLDetailsElement>("details.front-matter")!;
    expect(details.querySelector("summary")!.textContent).toBe("Front matter warning");
    const warning = details.querySelector('[role="alert"]')!;
    expect(warning.textContent).toContain("invalid or unsupported front matter");
    expect(warning.querySelector("pre")!.textContent).toBe("title: <b>x</b>\nitems: [\n");
    expect(details.querySelector("b")).toBeNull();
    expect(page().querySelector("h1")!.textContent).toBe("Broken");
  });
});

describe("sections", () => {
  const files: Files = {
    "guide.md": {
      kind: "markdown",
      text: "Preamble.\n\n# Guide\n\nIntro.\n\n## Install\n\nSteps.\n\n### Linux\n\nApt.\n\n## Use\n\nRead.\n",
    },
    "other.md": { kind: "markdown", text: "No headings here." },
  };

  it("collapses a section by its heading, and every section with Collapse all and Expand all", async () => {
    const { view, memory, section, action } = setup(files);
    await view.open("guide.md", "markdown");
    expect(action("Collapse all").closest<HTMLElement>(".reader-actions")!.hidden).toBe(false);
    // Icon-only controls, the same ones the Files panel uses, in the same order.
    const actions = [...view.element.querySelectorAll<HTMLButtonElement>(".reader-actions button")];
    expect(actions.map((button) => button.getAttribute("aria-label"))).toEqual(["Expand all", "Collapse all"]);
    for (const button of actions) {
      expect(button.className).toBe("icon-action");
      expect(button.title).toBe(button.getAttribute("aria-label"));
      expect(button.textContent).toBe("");
      expect(button.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    }
    expect(action("Expand all").querySelector("svg")?.dataset.icon).toBe("expand-all");
    expect(action("Collapse all").querySelector("svg")?.dataset.icon).toBe("collapse-all");

    view.element.querySelector<HTMLElement>("#install")!.click();
    expect(section("install").dataset.collapsed).toBe("true");
    expect(view.element.querySelector("#install")!.getAttribute("aria-expanded")).toBe("false");
    expect([...memory.collapsed("guide.md")]).toEqual(["install"]);

    view.element.querySelector<HTMLElement>("#install")!.click();
    expect(section("install").dataset.collapsed).toBe("false");
    expect(memory.collapsed("guide.md").size).toBe(0);

    action("Collapse all").click();
    for (const id of ["guide", "install", "linux", "use"]) expect(section(id).dataset.collapsed, id).toBe("true");
    expect([...memory.collapsed("guide.md")].sort()).toEqual(["guide", "install", "linux", "use"]);

    action("Expand all").click();
    for (const id of ["guide", "install", "linux", "use"]) expect(section(id).dataset.collapsed, id).toBe("false");
    expect(memory.collapsed("guide.md").size).toBe(0);

    await view.open("other.md", "markdown");
    expect(action("Collapse all").closest<HTMLElement>(".reader-actions")!.hidden).toBe(true);
  });

  it("keeps each document's collapsed sections when it is opened again", async () => {
    const { view, section } = setup(files);
    await view.open("guide.md", "markdown");
    view.element.querySelector<HTMLElement>("#use")!.click();
    await view.open("other.md", "markdown");
    await view.open("guide.md", "markdown");

    expect(section("use").dataset.collapsed).toBe("true");
    expect(section("install").dataset.collapsed).toBe("false");
  });

  it("applies a remembered state that arrives after the document is shown", async () => {
    const memory = new ReaderMemory();
    const { view, section } = setup(files, { memory });
    await view.open("guide.md", "markdown");

    memory.restore({ collapsedHeadings: { "guide.md": ["linux"] }, frontMatterOpen: true });
    view.applyMemory();
    expect(section("linux").dataset.collapsed).toBe("true");
  });
});

describe("links", () => {
  const files: Files = {
    "docs/guide.md": {
      kind: "markdown",
      text: [
        "# Guide",
        "",
        "[next](next.md#Part) [notes](../notes.txt) [gone](missing.md) [up](#guide)",
        "[web](https://example.com/) [doc](cloudless://team.cloudless.documents.team/documents/abc)",
        "",
        "## Deep",
        "",
        "### Deeper",
      ].join("\n"),
    },
    "docs/next.md": { kind: "markdown", text: "# Next" },
    "notes.txt": { kind: "text", text: "notes" },
  };

  it("points relative links at listed files and removes the href of a missing target", async () => {
    const { view, page, onOpenLink } = setup(files);
    await view.open("docs/guide.md", "markdown");
    const link = (text: string) => [...page().querySelectorAll("a")].find((anchor) => anchor.textContent === text)!;

    expect(link("next").dataset.path).toBe("docs/next.md");
    expect(link("next").dataset.fragment).toBe("Part");
    expect(link("notes").dataset.path).toBe("notes.txt");
    expect(link("gone").hasAttribute("href")).toBe(false);
    expect(link("gone").dataset.path).toBeUndefined();
    expect(link("gone").dataset.missing).toBe("true");
    expect(link("web").getAttribute("href")).toBe("https://example.com/");

    link("next").click();
    expect(onOpenLink).toHaveBeenCalledWith("docs/next.md", "Part");
    link("gone").click();
    expect(onOpenLink).toHaveBeenCalledTimes(1);
  });

  it("follows a fragment link within the document, expanding the sections around it", async () => {
    const { view, section } = setup(files);
    await view.open("docs/guide.md", "markdown");
    view.collapseAll();

    expect(view.reveal("deeper")).toBe(true);
    // The heading's own section opens too, so the jump shows what it names.
    expect(section("deeper").dataset.collapsed).toBe("false");
    expect(section("deep").dataset.collapsed).toBe("false");
    expect(section("guide").dataset.collapsed).toBe("false");
    expect(view.element.ownerDocument.activeElement?.id).toBe("deeper");

    expect(view.reveal("nowhere")).toBe(false);
  });

  it("hands a fragment link within the document to the caller, which decides how to follow it", async () => {
    const { view, page, onOpenLink } = setup(files);
    await view.open("docs/guide.md", "markdown");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    [...page().querySelectorAll("a")].find((anchor) => anchor.textContent === "up")!.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledWith("docs/guide.md", "guide");
  });

  it("hands an internal cloudless link to the Shell once, by click or middle click", async () => {
    const { view, page, onInternalLink } = setup(files);
    await view.open("docs/guide.md", "markdown");
    const anchor = [...page().querySelectorAll("a")].find((candidate) => candidate.textContent === "doc")!;
    expect(anchor.hasAttribute("target")).toBe(false);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    anchor.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(onInternalLink).toHaveBeenCalledTimes(1);
    expect(onInternalLink).toHaveBeenCalledWith("cloudless://team.cloudless.documents.team/documents/abc");

    anchor.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(onInternalLink).toHaveBeenCalledTimes(2);
  });

  it("stops following internal links from a document that was replaced", async () => {
    const { view, page, onInternalLink } = setup(files);
    await view.open("docs/guide.md", "markdown");
    const anchor = [...page().querySelectorAll("a")].find((candidate) => candidate.textContent === "doc")!;
    await view.open("docs/next.md", "markdown");
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(onInternalLink).not.toHaveBeenCalled();
  });

  it("opens a fragment given to open", async () => {
    const { view } = setup(files);
    await view.open("docs/guide.md", "markdown", { fragment: "deep" });
    expect(view.element.ownerDocument.activeElement?.id).toBe("deep");
    expect(view.hasFragment("deep")).toBe(true);
    expect(view.hasFragment("nowhere")).toBe(false);
  });

  it("keeps a heading reached by its address revealed when remembered state arrives later", async () => {
    const memory = new ReaderMemory();
    const { view, section } = setup(files, { memory });
    await view.open("docs/guide.md", "markdown", { fragment: "deeper" });

    memory.restore({ collapsedHeadings: { "docs/guide.md": ["guide", "deep"] } });
    view.applyMemory();
    expect(section("deeper").dataset.collapsed).toBe("false");
    expect(section("deep").dataset.collapsed).toBe("false");
    expect(section("guide").dataset.collapsed).toBe("false");
  });
});

describe("heading copy links", () => {
  const files: Files = {
    "docs/guide.md": { kind: "markdown", text: "# Guide\n\n## Body\n\nText.\n\n> ### Quoted\n" },
  };

  it("puts a copy-link button in every heading, which copies without toggling the section", async () => {
    const onCopyHeading = vi.fn(async () => ({ ok: true as const }));
    const { view, section } = setup(files, { onCopyHeading });
    await view.open("docs/guide.md", "markdown");

    const headings = [...view.element.querySelectorAll<HTMLElement>("article :is(h1, h2, h3)")];
    expect(headings.map((heading) => heading.id)).toEqual(["guide", "body", "quoted"]);
    for (const heading of headings) {
      expect(heading.classList.contains(INLINE_COPY_HOST_CLASS)).toBe(true);
      expect(heading.querySelector(`button.${INLINE_COPY_LINK_CLASS}`)).not.toBeNull();
    }
    const button = view.element.querySelector<HTMLButtonElement>(`#body button.${INLINE_COPY_LINK_CLASS}`)!;
    expect(button.getAttribute("aria-label")).toBe("Copy link to heading Body");

    button.click();
    await Promise.resolve();
    expect(onCopyHeading).toHaveBeenCalledWith("docs/guide.md", { id: "body", text: "Body" });
    expect(section("body").dataset.collapsed).toBe("false");
  });

  it("offers no copy-link buttons without a way to copy", async () => {
    const { view } = setup(files);
    await view.open("docs/guide.md", "markdown");
    expect(view.element.querySelector(`.${INLINE_COPY_LINK_CLASS}`)).toBeNull();
  });
});

describe("sanitizing", () => {
  it("removes scripts, event handlers, unsafe links and inline styles from hostile Markdown", async () => {
    const files: Files = {
      "hostile.md": {
        kind: "markdown",
        text: [
          "# Hostile",
          "<script>alert(1)</script>",
          '<img src="x" onerror="alert(1)">',
          "[click](javascript:alert(1)) [data](data:text/html,x) ![pic](javascript:alert(1))",
          '<a href="javascript:alert(1)">raw</a> <div style="color:red" onclick="x()">styled</div>',
          "| a |\n| -: |\n| 1 |",
        ].join("\n\n"),
      },
    };
    const { view, page } = setup(files);
    await view.open("hostile.md", "markdown");

    expect(page().querySelector("script, style, [style], [onerror], [onclick], iframe")).toBeNull();
    for (const anchor of page().querySelectorAll("a")) {
      expect(anchor.getAttribute("href") ?? "").not.toMatch(/^\s*(?:javascript|data|vbscript):/i);
    }
    expect(page().querySelector("img")).toBeNull();
    expect(page().querySelector("td")!.className).toBe("align-right");
    // Raw HTML is shown as text, never parsed.
    expect(page().textContent).toContain("<script>alert(1)</script>");
  });
});

describe("files that are not Markdown", () => {
  it("shows a text file in a <pre>, and an empty file as empty", async () => {
    const files: Files = {
      "notes.txt": { kind: "text", text: "# not a heading\n<b>raw</b>" },
      "story.html": { kind: "html", text: "<p>story</p>" },
      "empty.md": { kind: "markdown", text: "" },
      "empty.txt": { kind: "text", text: "" },
    };
    const { view, page } = setup(files);

    await view.open("notes.txt", "text");
    expect(page().querySelector("pre.plain-text")!.textContent).toBe("# not a heading\n<b>raw</b>");
    expect(page().querySelector("h1, b")).toBeNull();

    await view.open("story.html", "html");
    expect(page().querySelector("pre.plain-text")!.textContent).toBe("<p>story</p>");

    await view.open("empty.md", "markdown");
    expect(page().querySelector(".reader-empty")!.textContent).toBe("This file is empty.");
    await view.open("empty.txt", "text");
    expect(page().querySelector(".reader-empty")!.textContent).toBe("This file is empty.");
    expect(view.element.querySelector(".reader-title")!.textContent).toBe("empty.txt");
    expect(view.element.querySelector(".document-path")!.textContent).toBe("empty.txt");
  });

  it("shows an image file through the source", async () => {
    const { view, page, asset } = setup({ "images/logo.png": { kind: "image", dataUrl: PNG } });
    await view.open("images/logo.png", "image");
    expect(asset).toHaveBeenCalledWith("images/logo.png", expect.any(AbortSignal));
    const image = page().querySelector("img")!;
    expect(image.getAttribute("src")).toBe(PNG);
    expect(image.alt).toBe("logo.png");
  });
});

describe("images, code and diagrams", () => {
  const files: Files = {
    "guides/guide.md": {
      kind: "markdown",
      text: [
        "# Guide",
        "![logo](../images/logo.png) ![big](../images/big.png) ![unlisted](nowhere.png)",
        "```typescript\nconst a = 1;\n```",
        "```cobol\nDISPLAY 'HI'.\n```",
        "```mermaid\nflowchart LR\n  A --> B\n```",
      ].join("\n\n"),
    },
    "images/logo.png": { kind: "image", dataUrl: PNG },
    "images/big.png": { kind: "image", error: "markdown-artifacts.too_large" },
  };

  it("loads listed images, highlights known languages and draws diagrams after showing the text", async () => {
    const { view, page, highlight, diagrams, asset } = setup(files);
    let deliver: ((url: string) => void) | undefined;
    asset.mockImplementationOnce(() => new Promise((resolve) => (deliver = resolve)));
    await view.open("guides/guide.md", "markdown");

    const logo = page().querySelector<HTMLImageElement>('img[alt="logo"]')!;
    expect(logo.classList.contains("image-loading")).toBe(true);
    expect(logo.hasAttribute("src")).toBe(false);
    deliver!(PNG);
    await view.settled();

    expect(logo.getAttribute("src")).toBe(PNG);
    expect(logo.classList.contains("image-loading")).toBe(false);
    const unavailable = [...page().querySelectorAll('[data-image-unavailable="true"]')].map((node) => node.textContent);
    expect(unavailable).toEqual(["Image unavailable: big", "Image unavailable: unlisted"]);

    expect(highlight).toHaveBeenCalledWith("const a = 1;", "typescript");
    expect(highlight).toHaveBeenCalledWith("DISPLAY 'HI'.", "cobol");
    expect(page().querySelector(".shiki")!.textContent).toBe("const a = 1;");
    expect(page().querySelector('pre[data-highlight="cobol"]')!.textContent).toBe("DISPLAY 'HI'.");
    expect(diagrams.render).toHaveBeenCalledWith(page().querySelector("article"));
    expect(page().querySelector('pre[data-diagram="mermaid"]')!.textContent).toBe("flowchart LR\n  A --> B");
  });

  it("loads a listed image whose name has a space or a non-ASCII character by its real path", async () => {
    const { view, page, asset } = setup({
      "docs/guide.md": { kind: "markdown", text: "![shot](<Screen Shot 1.png>) ![map](图/地图.png)" },
      "docs/Screen Shot 1.png": { kind: "image", dataUrl: PNG },
      "docs/图/地图.png": { kind: "image", dataUrl: PNG },
    });
    await view.open("docs/guide.md", "markdown");
    await view.settled();

    expect(asset).toHaveBeenCalledWith("docs/Screen Shot 1.png", expect.any(AbortSignal));
    expect(asset).toHaveBeenCalledWith("docs/图/地图.png", expect.any(AbortSignal));
    expect(page().querySelector('img[alt="shot"]')!.getAttribute("src")).toBe(PNG);
    expect(page().querySelector('img[alt="map"]')!.getAttribute("src")).toBe(PNG);
    expect(page().querySelector('[data-image-unavailable="true"]')).toBeNull();
  });
});

describe("failures and ordering", () => {
  it.each([
    ["markdown-artifacts.too_large", "too large to show"],
    ["markdown-artifacts.not_text", "not UTF-8 text"],
    ["markdown-artifacts.not_found", "not in the folder any more"],
    ["markdown-artifacts.outside_root", "outside the mapped folder"],
    ["markdown-artifacts.storage_failed", "cannot be shown"],
  ])("explains %s", async (code, sentence) => {
    const { view, page } = setup({ "a.md": { kind: "markdown", error: code } });
    expect(await view.open("a.md", "markdown")).toBe("failed");

    const alert = page().querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(sentence);
    expect(alert.textContent).toContain(code);
    expect(page().querySelector("article")).toBeNull();
  });

  it("shows only the latest of overlapping opens, and ignores an aborted one", async () => {
    let release: (() => void) | undefined;
    const files: Files = { "slow.md": { kind: "markdown", text: "# Slow" }, "fast.md": { kind: "markdown", text: "# Fast" } };
    const setupResult = setup(files);
    const { view, page, read } = setupResult;
    read.mockImplementationOnce(
      (path: string) =>
        new Promise((resolve) => {
          release = () => resolve({ path, text: "# Slow", size: 6, mtime: 1 });
        }),
    );

    const slow = view.open("slow.md", "markdown");
    const fast = await view.open("fast.md", "markdown");
    release!();

    expect(fast).toBe("shown");
    expect(await slow).toBe("superseded");
    expect(page().querySelector("h1")!.textContent).toBe("Fast");
    expect(view.current()).toEqual({ path: "fast.md", kind: "markdown" });

    const aborted = new AbortController();
    aborted.abort();
    expect(await view.open("slow.md", "markdown", { signal: aborted.signal })).toBe("superseded");
    expect(page().querySelector('[role="alert"]')).toBeNull();
  });

  it("remembers each document's scroll position for the mount", async () => {
    const files: Files = { "a.md": { kind: "markdown", text: "# A" }, "b.md": { kind: "markdown", text: "# B" } };
    const { view, page } = setup(files);
    await view.open("a.md", "markdown");
    page().scrollTop = 120;
    page().dispatchEvent(new Event("scroll"));
    await view.open("b.md", "markdown");
    expect(page().scrollTop).toBe(0);
    await view.open("a.md", "markdown");
    expect(page().scrollTop).toBe(120);
  });

  it("keeps the scroll position when the shown file is read again", async () => {
    const files: Files = { "a.md": { kind: "markdown", text: "# A\n\n## Part" } };
    const { view, page, section } = setup(files);
    await view.open("a.md", "markdown");
    section("part").querySelector("h2")!.click();
    page().scrollTop = 40;

    await view.open("a.md", "markdown", { preserve: true });
    expect(page().scrollTop).toBe(40);
    expect(section("part").dataset.collapsed).toBe("true");
  });
});
