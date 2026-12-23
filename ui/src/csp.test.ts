// @vitest-environment happy-dom
/**
 * No inline styles and no `<style>` elements while fixtures render (the frame's `style-src`).
 *
 * happy-dom enforces no CSP, so `testing/csp.ts` stands in for it: a MutationObserver over the
 * mount root and the render host, plus watches on the DOM writes that WebKit refuses. Shiki is
 * real. Mermaid cannot lay out in happy-dom, so `testing/fake-mermaid.ts` writes what Mermaid
 * writes while it renders and returns Mermaid-shaped SVG; real Mermaid in WebKit under the exact
 * policy is `npm run test:csp`.
 */
import { adoptPackageStyles } from "@cloudless/package-ui-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { DiagramRenderer, importSvg } from "./diagrams";
import { CODE_FIXTURES, DIAGRAM_FIXTURES, renderFixtures } from "./render-fixtures";
import { CODE_STYLES } from "./styles/code";
import { DIAGRAM_STYLES } from "./styles/diagrams";
import { emulateStyleCsp, type CspEmulator } from "./testing/csp";
import { fakeMermaid, mermaidSvg } from "./testing/fake-mermaid";

let emulator: CspEmulator | undefined;

afterEach(async () => {
  await emulator?.stop();
  emulator = undefined;
  document.body.replaceChildren();
});

function mountRoot(): ShadowRoot {
  const host = document.createElement("div");
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  adoptPackageStyles(root, CODE_STYLES + DIAGRAM_STYLES);
  return root;
}

describe("rendering under the frame's style-src", () => {
  it("renders every code and diagram fixture with no refused style", async () => {
    const root = mountRoot();
    emulator = emulateStyleCsp([root, document.body]);

    const article = await renderFixtures(root, new DiagramRenderer(async () => fakeMermaid()));
    const refusals = await emulator.stop();

    expect(refusals).toEqual([]);
    expect(article.querySelectorAll(".shiki")).toHaveLength(CODE_FIXTURES.length - 1);
    expect(article.querySelector('[data-fixture="cobol"] pre.plain')?.textContent).toBe("DISPLAY 'HELLO'.");
    expect(article.querySelectorAll(".mermaid-diagram > svg")).toHaveLength(DIAGRAM_FIXTURES.length);
    expect(root.querySelectorAll("style")).toHaveLength(0);
    expect(document.querySelectorAll("style")).toHaveLength(0);
    expect(article.querySelectorAll(".mermaid-error")).toHaveLength(0);
    // Highlighted code carries classes only.
    expect(article.querySelectorAll(".shiki [style]")).toHaveLength(0);
    // Mermaid's inline declarations arrive through CSSOM.
    const flowchart = article.querySelector<SVGSVGElement>('[data-fixture="flowchart"] svg')!;
    expect(flowchart.style.getPropertyValue("max-width")).toBe("527.5px");
    expect(flowchart.querySelector<SVGElement>(".arrowMarkerPath")!.style.getPropertyValue("stroke-width")).toBe("1");
    // The off-screen render container is gone.
    expect(document.body.children).toHaveLength(1);
  });

  it("would refuse what Mermaid writes if it rendered without the guard", async () => {
    const root = mountRoot();
    const container = document.createElement("div");
    document.body.append(container);
    emulator = emulateStyleCsp([root, document.body]);

    await fakeMermaid().render("unguarded", DIAGRAM_FIXTURES[0].source, container);
    root.append(document.createElement("div"));
    (root.lastChild as HTMLElement).innerHTML = mermaidSvg("unguarded", DIAGRAM_FIXTURES[0].source);
    const refusals = await emulator.stop();

    const directives = new Set(refusals.map(({ directive }) => directive));
    expect(directives).toEqual(new Set(["style-src-attr", "style-src-elem"]));
    expect(refusals.some(({ detail }) => detail.startsWith("setAttribute on div"))).toBe(true);
    expect(refusals.some(({ detail }) => detail.startsWith("<style> added"))).toBe(true);
    expect(refusals.some(({ detail }) => detail.startsWith("innerHTML on g"))).toBe(true);
  });

  it("imports Mermaid's SVG markup with no refused style", async () => {
    const root = mountRoot();
    emulator = emulateStyleCsp([root]);

    const svg = importSvg(mermaidSvg("imported", DIAGRAM_FIXTURES[2].source))!;
    root.append(svg);
    const refusals = await emulator.stop();

    expect(refusals).toEqual([]);
    expect(svg.querySelector("style")).toBeNull();
    expect(svg.querySelector('[style=""]')).toBeNull();
  });
});
