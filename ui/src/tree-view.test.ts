// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildTree } from "./source";
import { emulateStyleCsp } from "./testing/csp";
import { createTreeView, type TreeView } from "./tree-view";

const tree = buildTree([
  { depth: 0, name: "Guides", kind: "folder" },
  { depth: 1, name: "Advanced", kind: "folder" },
  { depth: 2, name: "Deep Dive.md", kind: "markdown" },
  { depth: 1, name: "Welcome.md", kind: "markdown" },
  { depth: 0, name: "Reference", kind: "folder" },
  { depth: 1, name: "API.md", kind: "markdown" },
  { depth: 0, name: "notes.txt", kind: "text" },
]);

let view: TreeView | undefined;

afterEach(() => {
  view?.dispose();
  view = undefined;
  document.body.replaceChildren();
});

function setup(onSelect = vi.fn()) {
  view = createTreeView({ onSelect });
  document.body.append(view.element);
  view.setTree(tree);
  return { view, onSelect };
}

const rows = () => [...document.querySelectorAll<HTMLElement>('[role="treeitem"]')];
const labels = () => rows().map((row) => row.getAttribute("aria-label"));
const row = (name: string) => rows().find((candidate) => candidate.getAttribute("aria-label") === name)!;
const key = (target: Element, name: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
const filter = (text: string) => {
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("tree view", () => {
  it("uses ARIA tree semantics with a roving tabindex, starting expanded", () => {
    setup();

    const treeElement = document.querySelector('[role="tree"]')!;
    expect(treeElement.getAttribute("aria-label")).toBe("Files");
    expect(labels()).toEqual(["Guides", "Advanced", "Deep Dive.md", "Welcome.md", "Reference", "API.md", "notes.txt"]);
    expect(row("Guides").getAttribute("aria-level")).toBe("1");
    expect(row("Deep Dive.md").getAttribute("aria-level")).toBe("3");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("true");
    expect(row("Welcome.md").hasAttribute("aria-expanded")).toBe(false);
    expect(row("notes.txt").dataset.documentKind).toBe("text");
    expect(rows().filter((candidate) => candidate.tabIndex === 0)).toEqual([row("Guides")]);
    // Indentation is a CSSOM custom property, never a style attribute write.
    expect(row("Deep Dive.md").style.getPropertyValue("--tree-level")).toBe("2");
    expect(document.querySelector('label[for]')?.textContent).toBe("Filter files");
  });

  it("follows MD Here's DocumentTree keys", () => {
    const { onSelect } = setup();

    key(row("Guides"), "ArrowLeft");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("false");
    expect(labels()).not.toContain("Welcome.md");

    key(row("Guides"), "ArrowRight");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("true");
    key(row("Guides"), "ArrowRight");
    expect(document.activeElement).toBe(row("Advanced"));

    key(row("Advanced"), "ArrowDown");
    expect(document.activeElement).toBe(row("Deep Dive.md"));
    key(row("Deep Dive.md"), "ArrowLeft");
    expect(document.activeElement).toBe(row("Advanced"));
    key(row("Advanced"), "ArrowUp");
    expect(document.activeElement).toBe(row("Guides"));

    key(row("Guides"), "End");
    expect(document.activeElement).toBe(row("notes.txt"));
    expect(row("notes.txt").tabIndex).toBe(0);
    key(row("notes.txt"), "Home");
    expect(document.activeElement).toBe(row("Guides"));

    key(row("Guides"), " ");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("false");
    key(row("Guides"), "Enter");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("true");

    key(row("Guides"), "End");
    key(row("notes.txt"), "Enter");
    expect(onSelect).toHaveBeenCalledWith("notes.txt");

    // Modified keys are left to the Shell.
    const modified = new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, bubbles: true, cancelable: true });
    row("notes.txt").dispatchEvent(modified);
    expect(modified.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(row("notes.txt"));
  });

  it("opens files and toggles folders on click", () => {
    const { onSelect } = setup();

    row("Welcome.md").click();
    expect(onSelect).toHaveBeenCalledWith("Guides/Welcome.md");
    expect(row("Welcome.md").tabIndex).toBe(0);

    row("Reference").click();
    expect(row("Reference").getAttribute("aria-expanded")).toBe("false");
    expect(labels()).not.toContain("API.md");
  });

  it("marks the selected file", () => {
    setup();
    view!.setSelected("Reference/API.md");

    expect(row("API.md").getAttribute("aria-selected")).toBe("true");
    expect(row("API.md").classList.contains("selected")).toBe(true);
    expect(row("API.md").tabIndex).toBe(0);
    expect(row("Welcome.md").getAttribute("aria-selected")).toBe("false");
  });

  it("filters by name or path, expanding matches, and restores expansion and cursor when cleared", () => {
    setup();
    key(row("Guides"), "ArrowLeft");
    view!.setSelected("Reference/API.md");
    expect(labels()).toEqual(["Guides", "Reference", "API.md", "notes.txt"]);

    filter("DEEP");
    expect(labels()).toEqual(["Guides", "Advanced", "Deep Dive.md"]);
    expect(row("Guides").getAttribute("aria-expanded")).toBe("true");
    expect(rows().filter((candidate) => candidate.tabIndex === 0)).toEqual([row("Guides")]);

    filter("reference/");
    expect(labels()).toEqual(["Reference", "API.md"]);

    filter("nothing matches");
    expect(labels()).toEqual([]);
    expect(document.querySelector(".tree-empty")?.textContent).toBe("No files match the filter.");

    filter("");
    expect(labels()).toEqual(["Guides", "Reference", "API.md", "notes.txt"]);
    expect(row("Guides").getAttribute("aria-expanded")).toBe("false");
    expect(row("API.md").tabIndex).toBe(0);
  });

  it("toggles inside a filter apply to the filtered view only", () => {
    setup();
    filter(".md");
    row("Guides").click();
    expect(labels()).toEqual(["Guides", "Reference", "API.md"]);

    filter("");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("true");
    expect(labels()).toContain("Deep Dive.md");
  });

  it("collapses and expands every folder", () => {
    setup();
    view!.setSelected("Guides/Advanced/Deep Dive.md");

    view!.collapseAll();
    expect(labels()).toEqual(["Guides", "Reference", "notes.txt"]);
    expect(rows().every((candidate) => candidate.getAttribute("aria-expanded") !== "true")).toBe(true);
    // The cursor moves to the nearest visible ancestor.
    expect(row("Guides").tabIndex).toBe(0);

    view!.expandAll();
    expect(labels()).toEqual(["Guides", "Advanced", "Deep Dive.md", "Welcome.md", "Reference", "API.md", "notes.txt"]);
  });

  it("explains an empty tree", () => {
    view = createTreeView({ onSelect: vi.fn() });
    document.body.append(view.element);
    view.setTree([]);

    expect(rows()).toEqual([]);
    expect(document.querySelector(".tree-empty")?.textContent).toBe("No files to show.");
  });

  it("renders without a refused style", async () => {
    const csp = emulateStyleCsp([document.body]);
    setup();
    key(row("Guides"), "ArrowLeft");
    filter("api");
    filter("");
    view!.collapseAll();
    view!.expandAll();

    expect(await csp.stop()).toEqual([]);
  });

  it("removes itself and its listeners on dispose, idempotently", () => {
    const { onSelect } = setup();
    const element = view!.element;
    const first = row("Guides");
    view!.dispose();
    view!.dispose();

    expect(element.isConnected).toBe(false);
    first.click();
    expect(onSelect).not.toHaveBeenCalled();
  });
});
