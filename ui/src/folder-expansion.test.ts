import { describe, expect, it } from "vitest";

import { FolderExpansion } from "./folder-expansion";

describe("folder expansion", () => {
  it("starts with every folder collapsed", () => {
    const expansion = new FolderExpansion();

    expect(expansion.isExpanded("guides")).toBe(false);
    expect(expansion.isExpanded("guides/advanced")).toBe(false);
  });

  it("toggles one folder at a time, in both directions", () => {
    const expansion = new FolderExpansion();

    expansion.toggle("guides");
    expect(expansion.isExpanded("guides")).toBe(true);
    // Neither its children nor its siblings follow it.
    expect(expansion.isExpanded("guides/advanced")).toBe(false);
    expect(expansion.isExpanded("reference")).toBe(false);
    expansion.toggle("guides");
    expect(expansion.isExpanded("guides")).toBe(false);

    expansion.expandAll();
    expansion.toggle("guides");
    expect(expansion.isExpanded("guides")).toBe(false);
    expect(expansion.isExpanded("guides/advanced")).toBe(true);
    expect(expansion.isExpanded("reference")).toBe(true);
    expansion.toggle("guides");
    expect(expansion.isExpanded("guides")).toBe(true);
  });

  it("clears the exceptions on Expand all and Collapse all", () => {
    const expansion = new FolderExpansion();
    expansion.expandAll();
    expansion.toggle("guides");
    expansion.expandAll();
    expect(expansion.isExpanded("guides")).toBe(true);

    expansion.toggle("guides");
    expansion.collapseAll();
    expect(expansion.isExpanded("guides")).toBe(false);

    expansion.toggle("guides");
    expansion.collapseAll();
    expect(expansion.isExpanded("guides")).toBe(false);

    expansion.toggle("guides");
    expansion.expandAll();
    expect(expansion.isExpanded("guides")).toBe(true);
  });

  it("shows a folder never seen before by the last choice for all folders", () => {
    const expansion = new FolderExpansion();
    expansion.toggle("guides");
    expect(expansion.isExpanded("added")).toBe(false);

    expansion.expandAll();
    expansion.toggle("guides");
    expect(expansion.isExpanded("added")).toBe(true);

    expansion.collapseAll();
    expansion.toggle("guides");
    expect(expansion.isExpanded("added")).toBe(false);
  });
});
