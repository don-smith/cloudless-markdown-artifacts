/**
 * A test-only Mermaid that behaves like Mermaid 11 where the frame's CSP is concerned. Real
 * Mermaid cannot lay out in happy-dom (it has no SVG geometry), so this stand-in writes what
 * Mermaid writes while it renders, into the live render container:
 * - an enclosing `div` with a `style` attribute;
 * - a `<style>` element inserted into the SVG;
 * - `style` attributes set with `setAttribute`, as d3's `.attr("style", …)` does;
 * - label markup with `style` attributes through `innerHTML`, as d3's `.html()` does;
 * and returns SVG markup shaped like Mermaid's, with its `<style>` element and inline styles.
 */
import { vi } from "vitest";

import type { MermaidApi } from "../diagrams";

const SVG = "http://www.w3.org/2000/svg";

function kind(source: string): "flowchart" | "sequence" | "classDiagram" {
  const first = source.trimStart().split(/\s/u)[0] ?? "";
  if (first === "sequenceDiagram") return "sequence";
  if (first === "classDiagram") return "classDiagram";
  return "flowchart";
}

function labels(source: string): string[] {
  return [...source.matchAll(/[A-Za-z][\w.]*/gu)].map((match) => match[0]).slice(1, 6);
}

/** Mermaid-shaped SVG markup for `source`, with the `<style>` and inline styles Mermaid emits. */
export function mermaidSvg(id: string, source: string): string {
  const diagram = kind(source);
  const nodes = labels(source)
    .map(
      (label, index) =>
        `<g class="node default" id="${id}-node-${index}" transform="translate(${60 + index * 120}, 40)">` +
        `<rect class="basic label-container" style="" x="-50" y="-20" width="100" height="40"/>` +
        `<g class="label" style="" transform="translate(0, -8)"><rect class="background" style="stroke: none;"/>` +
        `<text y="-10.1"><tspan class="text-outer-tspan row" x="0" dy="1.1em">${label}</tspan></text></g></g>`,
    )
    .join("");
  return (
    `<svg id="${id}" width="100%" xmlns="${SVG}" xmlns:xlink="http://www.w3.org/1999/xlink" class="${diagram}" ` +
    `style="max-width: 527.5px;" viewBox="0 0 527.5 170" role="graphics-document document" aria-roledescription="${diagram}">` +
    `<style>#${id}{font-family:"trebuchet ms",verdana,arial,sans-serif;font-size:16px;fill:#333;}` +
    `#${id} .node rect{fill:#ECECFF;stroke:#9370DB;stroke-width:1px;}#${id} .flowchart-link{stroke:#333333;fill:none;}</style>` +
    `<g><marker id="${id}_${diagram}-pointEnd" class="marker ${diagram}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8" orient="auto">` +
    `<path d="M 0 0 L 10 5 L 0 10 z" class="arrowMarkerPath" style="stroke-width: 1; stroke-dasharray: 1, 0;"/></marker>` +
    `<g class="root"><g class="edgePaths"><path d="M110,40L190,40" class="edge-thickness-normal edge-pattern-solid flowchart-link" ` +
    `style="stroke-dasharray: 0, 0;" marker-end="url(#${id}_${diagram}-pointEnd)"/></g>` +
    `<g class="nodes">${nodes}</g></g></g></svg>`
  );
}

/** A `MermaidApi` whose `render` writes inline styles into the live container, as Mermaid does. */
export function fakeMermaid(overrides: Partial<MermaidApi> = {}): MermaidApi {
  return {
    initialize: vi.fn(),
    parse: vi.fn().mockResolvedValue({ diagramType: "flowchart-v2" }),
    render: vi.fn(async (id: string, source: string, container: HTMLElement) => {
      container.innerHTML = "";
      const enclosing = document.createElement("div");
      enclosing.id = `d${id}`;
      enclosing.setAttribute("style", "font-family: trebuchet ms");
      container.appendChild(enclosing);
      const svg = document.createElementNS(SVG, "svg");
      svg.id = id;
      enclosing.appendChild(svg);
      const group = document.createElementNS(SVG, "g");
      svg.appendChild(group);
      const style = document.createElement("style");
      style.innerHTML = `#${id} .node rect{fill:#ECECFF;}`;
      svg.insertBefore(style, group);
      const rect = document.createElementNS(SVG, "rect");
      rect.setAttribute("style", "fill: #ECECFF; stroke: #9370DB");
      group.appendChild(rect);
      const label = document.createElementNS(SVG, "g");
      label.innerHTML = '<text style="fill: #333">label</text>';
      group.appendChild(label);
      await Promise.resolve();
      return { svg: mermaidSvg(id, source) };
    }),
    ...overrides,
  };
}
