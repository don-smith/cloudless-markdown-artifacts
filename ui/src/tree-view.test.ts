// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { FolderExpansion } from "./folder-expansion";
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
  view = createTreeView({ expansion: new FolderExpansion(), onSelect });
  document.body.append(view.element);
  view.setTree(tree);
  return { view, onSelect };
}

function setupExpanded(onSelect = vi.fn()) {
  const result = setup(onSelect);
  result.view.expandAll();
  return result;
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
  it("starts with every folder collapsed", () => {
    setup();

    expect(labels()).toEqual(["Guides", "Reference", "notes.txt"]);
    expect(row("Guides").getAttribute("aria-expanded")).toBe("false");
    expect(row("Reference").getAttribute("aria-expanded")).toBe("false");
    expect(rows().filter((candidate) => candidate.tabIndex === 0)).toEqual([row("Guides")]);

    // Opening a folder shows the folders in it collapsed.
    row("Guides").click();
    expect(labels()).toEqual(["Guides", "Advanced", "Welcome.md", "Reference", "notes.txt"]);
    expect(row("Advanced").getAttribute("aria-expanded")).toBe("false");
  });

  it("uses ARIA tree semantics with a roving tabindex", () => {
    setupExpanded();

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
    const { onSelect } = setupExpanded();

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
    const { onSelect } = setupExpanded();

    row("Welcome.md").click();
    expect(onSelect).toHaveBeenCalledWith("Guides/Welcome.md");
    expect(row("Welcome.md").tabIndex).toBe(0);

    row("Reference").click();
    expect(row("Reference").getAttribute("aria-expanded")).toBe("false");
    expect(labels()).not.toContain("API.md");
  });

  it("marks the selected file", () => {
    setupExpanded();
    view!.setSelected("Reference/API.md");

    expect(row("API.md").getAttribute("aria-selected")).toBe("true");
    expect(row("API.md").classList.contains("selected")).toBe(true);
    expect(row("API.md").tabIndex).toBe(0);
    expect(row("Welcome.md").getAttribute("aria-selected")).toBe("false");
  });

  it("filters by name or path, expanding matches, and restores expansion and cursor when cleared", () => {
    setupExpanded();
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
    setupExpanded();
    filter(".md");
    row("Guides").click();
    expect(labels()).toEqual(["Guides", "Reference", "API.md"]);

    filter("");
    expect(row("Guides").getAttribute("aria-expanded")).toBe("true");
    expect(labels()).toContain("Deep Dive.md");
  });

  it("filtering a collapsed tree shows every match, and changes nothing once cleared", () => {
    setup();
    row("Reference").click();
    const before = ["Guides", "Reference", "API.md", "notes.txt"];
    expect(labels()).toEqual(before);

    filter(".md");
    const matches = ["Guides", "Advanced", "Deep Dive.md", "Welcome.md", "Reference", "API.md"];
    expect(labels()).toEqual(matches);
    // One folder closed and opened again, another left closed.
    row("Guides").click();
    row("Guides").click();
    row("Reference").click();
    expect(labels()).toEqual(matches.slice(0, -1));
    filter("");
    expect(labels()).toEqual(before);

    // Expand all and Collapse all stay inside the filter too.
    filter(".md");
    view!.collapseAll();
    expect(labels()).toEqual(["Guides", "Reference"]);
    filter("");
    expect(labels()).toEqual(before);
    filter(".md");
    view!.collapseAll();
    view!.expandAll();
    expect(labels()).toEqual(matches);
    filter("");
    expect(labels()).toEqual(before);
  });

  it("collapses and expands every folder", () => {
    setupExpanded();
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
    view = createTreeView({ expansion: new FolderExpansion(), onSelect: vi.fn() });
    document.body.append(view.element);
    view.setTree([]);

    expect(rows()).toEqual([]);
    expect(document.querySelector(".tree-empty")?.textContent).toBe("No files to show.");
  });

  it("renders without a refused style", async () => {
    const csp = emulateStyleCsp([document.body]);
    setupExpanded();
    key(row("Guides"), "ArrowLeft");
    filter("api");
    filter("");
    view!.collapseAll();
    view!.expandAll();

    expect(await csp.stop()).toEqual([]);
  });

  it("gives each row its position among its siblings", () => {
    setupExpanded();

    expect(row("Guides").getAttribute("aria-posinset")).toBe("1");
    expect(row("Guides").getAttribute("aria-setsize")).toBe("3");
    expect(row("notes.txt").getAttribute("aria-posinset")).toBe("3");
    expect(row("Advanced").getAttribute("aria-setsize")).toBe("2");
    expect(row("Welcome.md").getAttribute("aria-posinset")).toBe("2");
    expect(row("API.md").getAttribute("aria-setsize")).toBe("1");
  });

  describe("a large tree", () => {
    /** 50 folders of 100 files: 5,050 rows when expanded. */
    const large = buildTree(
      Array.from({ length: 50 }, (_, folder) => [
        { depth: 0, name: `folder ${folder + 1}`, kind: "folder" as const },
        ...Array.from({ length: 100 }, (_, file) => ({
          depth: 1,
          name: `f${folder + 1}-${file + 1}.md`,
          kind: "markdown" as const,
        })),
      ]).flat(),
    );
    const ROWS = 5050;
    const treeElement = () => document.querySelector<HTMLElement>('[role="tree"]')!;
    const spacers = () =>
      [...treeElement().querySelectorAll<HTMLElement>(".tree-spacer")].map((spacer) =>
        spacer.style.getPropertyValue("height"));

    function setupLarge(viewport?: number) {
      view = createTreeView({ expansion: new FolderExpansion(), onSelect: vi.fn() });
      document.body.append(view.element);
      if (viewport !== undefined) {
        Object.defineProperty(treeElement(), "clientHeight", { configurable: true, value: viewport });
      }
      view.setTree(large);
      view.expandAll();
      return view;
    }

    const scrollTo = (top: number) => {
      treeElement().scrollTop = top;
      treeElement().dispatchEvent(new Event("scroll"));
    };

    it("draws only a window of rows, with spacers for the rest", () => {
      setupLarge();

      expect(rows().length).toBeGreaterThan(0);
      expect(rows().length).toBeLessThan(400);
      expect(labels()[0]).toBe("folder 1");
      expect(row("f1-1.md").getAttribute("aria-posinset")).toBe("1");
      expect(row("f1-1.md").getAttribute("aria-setsize")).toBe("100");
      // Spacers are not tree items, and together with the rows they cover every row.
      expect(treeElement().querySelectorAll(".tree-spacer[aria-hidden='true']")).toHaveLength(2);
      const [top, bottom] = spacers().map((height) => Number.parseFloat(height));
      expect(top).toBe(0);
      expect(bottom! / 28).toBe(ROWS - rows().length);
    });

    it("draws the rows scrolled into view", () => {
      setupLarge(280);
      expect(rows().length).toBeLessThan(100);

      scrollTo(28 * 3000);
      expect(labels()).toContain("f30-71.md");
      expect(labels()).not.toContain("folder 1");
      const [top, bottom] = spacers().map((height) => Number.parseFloat(height));
      expect(top! / 28 + rows().length + bottom! / 28).toBe(ROWS);
      // The tab stop stays on a drawn row while the cursor is out of view.
      expect(rows().filter((candidate) => candidate.tabIndex === 0)).toHaveLength(1);
    });

    it("moves the cursor to the last and first rows, drawing and focusing them", () => {
      setupLarge(280);
      key(row("folder 1"), "End");
      expect(document.activeElement).toBe(row("f50-100.md"));
      expect(labels()).not.toContain("folder 1");

      key(row("f50-100.md"), "Home");
      expect(document.activeElement).toBe(row("folder 1"));
      expect(labels()).not.toContain("f50-100.md");
    });

    it("collapses and expands every folder, drawing only a window", () => {
      setupLarge(280);
      view!.collapseAll();
      expect(labels().every((label) => label!.startsWith("folder "))).toBe(true);
      expect(rows().length + Number.parseFloat(spacers()[1]!) / 28).toBe(50);
      view!.expandAll();
      expect(rows().length).toBeLessThan(100);
      expect(labels()[0]).toBe("folder 1");
    });

    it("keeps the cursor when a drawn row takes focus", () => {
      setupLarge(280);
      scrollTo(28 * 1000);
      const target = row("f10-91.md");
      target.focus();
      expect(target.tabIndex).toBe(0);
      expect(rows().filter((candidate) => candidate.tabIndex === 0)).toEqual([target]);
      key(target, "ArrowDown");
      expect(document.activeElement).toBe(row("f10-92.md"));
    });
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
