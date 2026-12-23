// @vitest-environment happy-dom
// Adapted from mdhere@790e6b0:src/lib/markdown/mermaid.test.ts
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DIAGRAM_PLACEHOLDER_SELECTOR,
  DOCUMENT_STYLE_REFUSAL,
  DiagramRenderer,
  type MermaidApi,
  hasDocumentStyleOverride,
  importSvg,
  mermaidConfig,
} from "./diagrams";
import { fakeMermaid, mermaidSvg } from "./testing/fake-mermaid";

afterEach(() => {
  document.body.replaceChildren();
});

function articleWith(...sources: string[]): HTMLElement {
  const article = document.createElement("article");
  for (const source of sources) {
    const placeholder = document.createElement("pre");
    placeholder.dataset.diagram = "mermaid";
    placeholder.textContent = source;
    article.append(placeholder);
  }
  document.body.append(article);
  return article;
}

function mermaidApi(overrides: Partial<MermaidApi> = {}): MermaidApi {
  return {
    initialize: vi.fn(),
    parse: vi.fn().mockResolvedValue({ diagramType: "flowchart-v2" }),
    render: vi.fn().mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><title>Diagram</title></svg>' }),
    ...overrides,
  };
}

function rendererFor(api: MermaidApi, host?: HTMLElement): DiagramRenderer {
  return new DiagramRenderer(async () => api, host === undefined ? undefined : () => host);
}

describe("mermaidConfig", () => {
  it("renders strictly, with SVG labels in the given font, and protects that from directives", () => {
    expect(mermaidConfig("Inter, sans-serif")).toEqual({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      fontFamily: "Inter, sans-serif",
      secure: expect.arrayContaining([
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "suppressErrorRendering",
        "maxEdges",
        "theme",
        "themeVariables",
        "themeCSS",
        "darkMode",
        "fontFamily",
        "htmlLabels",
        "flowchart",
      ]),
    });
  });
});

describe("DiagramRenderer", () => {
  it("configures Mermaid and replaces each placeholder with an imported SVG", async () => {
    const api = mermaidApi();
    const article = articleWith("flowchart LR\n  A --> B");

    await rendererFor(api).render(article);

    expect(api.initialize).toHaveBeenCalledWith(mermaidConfig("sans-serif"));
    expect(api.parse).toHaveBeenCalledWith("flowchart LR\n  A --> B");
    expect(api.render).toHaveBeenCalledWith(
      expect.stringMatching(/^markdown-artifacts-mermaid-\d+$/),
      "flowchart LR\n  A --> B",
      expect.any(HTMLElement),
    );
    expect(article.querySelector(".mermaid-diagram > svg title")?.textContent).toBe("Diagram");
    expect(article.querySelector(DIAGRAM_PLACEHOLDER_SELECTOR)).toBeNull();
    const renderContainer = vi.mocked(api.render).mock.calls[0]?.[2];
    expect(renderContainer?.isConnected).toBe(false);
  });

  it("lays out in the render host, hidden through CSSOM, and leaves nothing behind", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let seen: { parent: Node | null; visibility: string; hidden: string | null } | undefined;
    const api = mermaidApi({
      render: vi.fn(async (_id: string, _source: string, container: HTMLElement) => {
        seen = {
          parent: container.parentNode,
          visibility: container.style.getPropertyValue("visibility"),
          hidden: container.getAttribute("aria-hidden"),
        };
        return { svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' };
      }),
    });

    await rendererFor(api, host).render(articleWith("flowchart LR\n  A --> B"));

    expect(seen).toEqual({ parent: host, visibility: "hidden", hidden: "true" });
    expect(host.childNodes).toHaveLength(0);
  });

  it("renders articles one at a time, in call order", async () => {
    let resolveFirstParse: (() => void) | undefined;
    const api = mermaidApi({
      parse: vi
        .fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => (resolveFirstParse = resolve)))
        .mockResolvedValue({ diagramType: "flowchart-v2" }),
    });
    const renderer = rendererFor(api);
    const first = articleWith("flowchart LR\n  A --> B");
    const second = articleWith("flowchart LR\n  C --> D");

    const firstRender = renderer.render(first);
    const secondRender = renderer.render(second);
    await vi.waitFor(() => expect(api.parse).toHaveBeenCalledTimes(1));

    expect(api.initialize).toHaveBeenCalledTimes(1);
    resolveFirstParse?.();
    await Promise.all([firstRender, secondRender]);

    expect(api.initialize).toHaveBeenCalledTimes(2);
    expect(first.querySelector("svg")).not.toBeNull();
    expect(second.querySelector("svg")).not.toBeNull();
  });

  it("loads Mermaid once, on the first article that has a diagram", async () => {
    const load = vi.fn(async () => mermaidApi());
    const renderer = new DiagramRenderer(load);

    await renderer.render(document.createElement("article"));
    expect(load).not.toHaveBeenCalled();
    await renderer.render(articleWith("flowchart LR\n  A --> B"));
    await renderer.render(articleWith("flowchart LR\n  C --> D"));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps the source and shows the reason when Mermaid cannot load, then retries", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("Mermaid failed to load")).mockResolvedValue(mermaidApi());
    const renderer = new DiagramRenderer(load);
    const article = articleWith("flowchart LR\n  A --> B");

    await renderer.render(article);
    expect(article.querySelector(DIAGRAM_PLACEHOLDER_SELECTOR)?.textContent).toBe("flowchart LR\n  A --> B");
    expect(article.querySelector('[role="alert"]')?.textContent).toBe("Mermaid failed to load");

    const retry = articleWith("flowchart LR\n  C --> D");
    await renderer.render(retry);
    expect(retry.querySelector("svg")).not.toBeNull();
  });

  it("binds Mermaid functions to the rendered diagram", async () => {
    const bindFunctions = vi.fn();
    const article = articleWith("flowchart LR\n  A --> B");

    await rendererFor(
      mermaidApi({
        render: vi.fn().mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', bindFunctions }),
      }),
    ).render(article);

    expect(bindFunctions).toHaveBeenCalledWith(article.querySelector(".mermaid-diagram"));
  });

  it.each([
    ["parse", (api: MermaidApi) => vi.mocked(api.parse).mockRejectedValue(new Error("Invalid syntax")), "Invalid syntax"],
    ["render", (api: MermaidApi) => vi.mocked(api.render).mockRejectedValue(new Error("Layout failed")), "Layout failed"],
    [
      "output",
      (api: MermaidApi) => vi.mocked(api.render).mockResolvedValue({ svg: "<div>not svg</div>" }),
      "Mermaid did not produce an SVG diagram.",
    ],
  ])("keeps the source fence and adds a visible reason when %s fails", async (_, fail, reason) => {
    const api = mermaidApi();
    fail(api);
    const article = articleWith("not a diagram");

    await rendererFor(api).render(article);

    expect(article.querySelector("pre")?.textContent).toBe("not a diagram");
    expect(article.querySelector('[role="alert"]')?.textContent).toBe(reason);
    expect(document.body.children).toHaveLength(1);
  });

  it("allows style words inside quoted Mermaid labels", async () => {
    const api = mermaidApi();
    const article = articleWith('flowchart LR; A["CSS; style guide"] --> B');

    await rendererFor(api).render(article);

    expect(api.parse).toHaveBeenCalledWith('flowchart LR; A["CSS; style guide"] --> B');
    expect(article.querySelector("svg")).not.toBeNull();
  });

  it.each([
    "classDef danger fill:#ff0000",
    "style A fill:#ff0000",
    "linkStyle 0 stroke:#ff0000",
    "cssClass A danger",
  ])("keeps source when a semicolon introduces Mermaid %s", async (command) => {
    const api = mermaidApi();
    const article = articleWith(`flowchart LR; A --> B; ${command}`);

    await rendererFor(api).render(article);

    expect(article.querySelector("pre")?.textContent).toContain(command);
    expect(article.querySelector('[role="alert"]')?.textContent).toBe(DOCUMENT_STYLE_REFUSAL);
    expect(api.parse).not.toHaveBeenCalled();
    expect(api.render).not.toHaveBeenCalled();
  });

  it("abandons a placeholder removed while parsing is pending", async () => {
    let resolveParse: (() => void) | undefined;
    const api = mermaidApi({
      parse: vi.fn().mockImplementation(() => new Promise<void>((resolve) => (resolveParse = resolve))),
    });
    const article = articleWith("flowchart LR\n  A --> B");
    const placeholder = article.querySelector("pre")!;

    const pending = rendererFor(api).render(article);
    await vi.waitFor(() => expect(api.parse).toHaveBeenCalled());
    placeholder.remove();
    resolveParse?.();
    await pending;

    expect(api.render).not.toHaveBeenCalled();
    expect(article.querySelector("svg")).toBeNull();
  });

  it("renders placeholders inside a ShadowRoot", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const placeholder = document.createElement("pre");
    placeholder.dataset.diagram = "mermaid";
    placeholder.textContent = "sequenceDiagram\n  A->>B: hi";
    root.append(placeholder);

    await rendererFor(fakeMermaid()).render(root);

    expect(root.querySelector(".mermaid-diagram > svg")?.getAttribute("class")).toBe("sequence");
  });
});

describe("hasDocumentStyleOverride", () => {
  it.each([
    ["flowchart LR\n  A --> B", false],
    ["flowchart LR\n  style A fill:#f00", true],
    ["flowchart LR\n  %% style A fill:#f00\n  A --> B", false],
    ['flowchart LR\n  A["linkStyle"] --> B', false],
    ["classDiagram\n  cssClass A danger", true],
    ["flowchart LR\n  A --> B\n    CLASSDEF x fill:#f00", true],
  ])("%j → %s", (source, expected) => {
    expect(hasDocumentStyleOverride(source)).toBe(expected);
  });
});

describe("importSvg", () => {
  it("removes Mermaid's <style> and moves every inline declaration into CSSOM", () => {
    const svg = importSvg(mermaidSvg("m1", "flowchart LR\n  A --> B"))!;

    expect(svg.ownerDocument).toBe(document);
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.getElementsByTagName("style")).toHaveLength(0);
    expect(svg.style.getPropertyValue("max-width")).toBe("527.5px");
    const marker = svg.querySelector<SVGElement>(".arrowMarkerPath")!;
    expect(marker.style.getPropertyValue("stroke-width")).toBe("1");
    expect(marker.style.getPropertyValue("stroke-dasharray")).toBe("1, 0");
    const background = svg.querySelector<SVGElement>("rect.background")!;
    expect(background.style.getPropertyValue("stroke")).toBe("none");
    // An empty `style=""` is dropped, not carried over.
    expect(svg.querySelector('[style=""]')).toBeNull();
  });

  it.each(["", "<div>html</div>", "<svg", "not markup"])("refuses %j", (markup) => {
    expect(importSvg(markup)).toBeNull();
  });
});
