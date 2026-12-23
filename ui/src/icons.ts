/**
 * Icon-only actions shared by the Files panel and the reader toolbar, so Expand all and Collapse
 * all look and behave the same in both places. Styled by `.icon-action` in `styles.ts`.
 *
 * The icons are 24x24 stroke chevron pairs drawn in `currentColor`, like the SDK's copy icon:
 * chevrons pointing apart to expand everything, and pointing together to collapse everything.
 * They are built with DOM APIs, with no inline style, so the frame's `style-src` allows them.
 */

export type IconName = "expand-all" | "collapse-all";

const SVG_NS = "http://www.w3.org/2000/svg";

/** Each icon's polylines, as `points` lists. */
const ICONS: Readonly<Record<IconName, readonly string[]>> = {
  "expand-all": ["7 15 12 20 17 15", "7 9 12 4 17 9"],
  "collapse-all": ["7 20 12 15 17 20", "7 4 12 9 17 4"],
};

/** A decorative SVG icon, hidden from assistive technology. */
export function createIcon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.dataset.icon = name;
  for (const points of ICONS[name]) {
    const line = document.createElementNS(SVG_NS, "polyline");
    line.setAttribute("points", points);
    svg.append(line);
  }
  return svg;
}

/** An icon-only button whose accessible name and tooltip are `label`. */
export function createIconButton(icon: IconName, label: string, run: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-action";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.append(createIcon(icon));
  button.addEventListener("click", run);
  return button;
}

/** The Expand all and Collapse all pair, in that order, for a toolbar. */
export function createExpandCollapseButtons(handlers: Readonly<{ expandAll: () => void; collapseAll: () => void }>): Readonly<{
  expandAll: HTMLButtonElement;
  collapseAll: HTMLButtonElement;
}> {
  return {
    expandAll: createIconButton("expand-all", "Expand all", handlers.expandAll),
    collapseAll: createIconButton("collapse-all", "Collapse all", handlers.collapseAll),
  };
}
