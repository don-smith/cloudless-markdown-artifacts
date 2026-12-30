import { rememberedStateBytes } from "@cloudless/package-ui-sdk";
import { describe, expect, it, vi } from "vitest";

import { FolderExpansion, MAX_FOLDER_EXCEPTIONS } from "./folder-expansion";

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

describe("revealing a file", () => {
  it("expands every folder that contains the file, and no other", () => {
    const expansion = new FolderExpansion();
    expansion.reveal("guides/advanced/deep.md");
    expect(["guides", "guides/advanced"].map((path) => expansion.isExpanded(path))).toEqual([true, true]);
    expect(["guides/other", "reference", "guides/advanced/deep.md"].map((path) => expansion.isExpanded(path)))
      .toEqual([false, false, false]);
  });

  it("opens the closed folders of an expanded tree", () => {
    const expansion = new FolderExpansion();
    expansion.open("root-a");
    expansion.expandAll();
    for (const path of ["guides", "guides/advanced", "reference"]) expansion.toggle(path);
    expansion.reveal("guides/advanced/deep.md");
    expect(expansion.state(32_768)).toEqual({ rootId: "root-a", expandedByDefault: true, exceptions: ["reference"] });
  });

  it("reports one change, and none when nothing needed expanding", () => {
    const onChange = vi.fn();
    const expansion = new FolderExpansion(onChange);
    expansion.reveal("README.md");
    expect(onChange).not.toHaveBeenCalled();
    expansion.reveal("guides/advanced/deep.md");
    expect(onChange).toHaveBeenCalledTimes(1);
    expansion.reveal("guides/advanced/deep.md");
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("remembered folder expansion", () => {
  const BUDGET = 32_768;
  const opened = (rootId = "root-a", onChange?: () => void) => {
    const expansion = new FolderExpansion(onChange);
    expansion.open(rootId);
    return expansion;
  };

  it("reports each change a person makes, but not restoring or opening a folder", () => {
    const onChange = vi.fn();
    const expansion = new FolderExpansion(onChange);
    expansion.restore({ rootId: "root-a", expandedByDefault: true, exceptions: ["guides"] });
    expansion.open("root-a");
    expansion.open("root-b");
    expect(onChange).not.toHaveBeenCalled();

    expansion.toggle("guides");
    expansion.expandAll();
    expansion.collapseAll();
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("saves the default and its exceptions, and nothing for a tree that is all collapsed", () => {
    const expansion = opened();
    expect(expansion.state(BUDGET)).toBeUndefined();

    expansion.toggle("guides");
    expect(expansion.state(BUDGET)).toEqual({ rootId: "root-a", expandedByDefault: false, exceptions: ["guides"] });
    expansion.toggle("guides");
    expect(expansion.state(BUDGET)).toBeUndefined();

    expansion.expandAll();
    expect(expansion.state(BUDGET)).toEqual({ rootId: "root-a", expandedByDefault: true, exceptions: [] });
  });

  it.each([false, true])("restores what it saved for the same folder, with expandedByDefault %s", (expandedByDefault) => {
    const first = opened();
    if (expandedByDefault) first.expandAll();
    first.toggle("guides");
    first.toggle("reference");
    const saved = first.state(BUDGET);

    const second = new FolderExpansion();
    second.restore(saved);
    // Kept until the mapped folder is known, so a save made before then does not lose it.
    expect(second.state(BUDGET)).toEqual(saved);
    second.open("root-a");
    expect(second.isExpanded("guides")).toBe(!expandedByDefault);
    expect(second.isExpanded("other")).toBe(expandedByDefault);
    expect(second.state(BUDGET)).toEqual(saved);
  });

  it("starts collapsed for another folder, and keeps the tree when the same one opens again", () => {
    const expansion = new FolderExpansion();
    expansion.restore({ rootId: "root-a", expandedByDefault: true, exceptions: ["guides"] });
    expansion.open("root-b");
    expect(expansion.isExpanded("guides")).toBe(false);
    expect(expansion.isExpanded("other")).toBe(false);
    expect(expansion.state(BUDGET)).toBeUndefined();

    expansion.toggle("guides");
    expansion.open("root-b");
    expect(expansion.isExpanded("guides")).toBe(true);
    expansion.open("root-c");
    expect(expansion.isExpanded("guides")).toBe(false);
  });

  it("saves the 512 most recently changed exceptions, and keeps the others on screen", () => {
    const expansion = opened();
    for (let index = 0; index < MAX_FOLDER_EXCEPTIONS + 2; index += 1) expansion.toggle(`f${index}`);
    // Changed again, so it is the most recent.
    expansion.toggle("f0");
    expansion.toggle("f0");

    const { exceptions } = expansion.state(BUDGET)!;
    expect(exceptions).toHaveLength(MAX_FOLDER_EXCEPTIONS);
    expect(exceptions[0]).toBe("f3");
    expect(exceptions.at(-1)).toBe("f0");
    expect(expansion.isExpanded("f1")).toBe(true);
    expect(expansion.isExpanded("f2")).toBe(true);
  });

  it("fills the byte budget exactly, in UTF-8, dropping the least recently changed first", () => {
    const expansion = opened();
    for (const path of ["oldest", 'quoted "ü"', "日本/語", "newest"]) expansion.toggle(path);
    const all = expansion.state(BUDGET)!;
    const bytes = rememberedStateBytes(all);

    expect(expansion.state(bytes)).toEqual(all);
    expect(expansion.state(bytes - 1)!.exceptions).toEqual(['quoted "ü"', "日本/語", "newest"]);
    expect(expansion.isExpanded("oldest")).toBe(true);
  });

  it("leaves out paths the contract refuses", () => {
    const expansion = opened();
    for (const path of ["", "/absolute", "x".repeat(4097)]) expansion.toggle(path);
    expect(expansion.state(BUDGET)).toBeUndefined();
    expansion.toggle("x".repeat(4096));
    expect(expansion.state(BUDGET)!.exceptions).toEqual(["x".repeat(4096)]);
  });
});
