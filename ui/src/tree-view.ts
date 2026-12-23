import { filterTree } from "./reader/filter-tree";
import { initialExpandedPaths, visibleItems, type VisibleTreeItem } from "./reader/visible-items";
import type { TreeNode } from "./source";

/**
 * The Files tree: an ARIA tree with a roving tabindex, a filter, and Expand all / Collapse all.
 *
 * Keyboard behaviour follows MD Here's `DocumentTree` (mdhere@790e6b0:
 * src/lib/components/DocumentTree.svelte): Up and Down move, Home and End jump, Right expands a
 * folder or moves into it, Left collapses it or moves to its parent, Enter and Space open a file
 * or toggle a folder.
 *
 * Folders start expanded; collapsed folders are remembered for the mount. While a filter is
 * active every matching folder is shown expanded, and toggles apply to the filtered view only, so
 * clearing the filter brings back the earlier expansion and cursor.
 */
export type TreeView = Readonly<{
  /** The filter field and the tree. */
  element: HTMLElement;
  setTree(nodes: TreeNode[]): void;
  /** Marks the open file. */
  setSelected(path: string | undefined): void;
  expandAll(): void;
  collapseAll(): void;
  /** Moves focus to the tree's current row. */
  focus(): void;
  dispose(): void;
}>;

export type TreeViewOptions = Readonly<{
  /** Called when a file row is opened. */
  onSelect: (path: string) => void;
}>;

let sequence = 0;

export function createTreeView(options: TreeViewOptions): TreeView {
  sequence += 1;
  const element = document.createElement("div");
  element.className = "tree-view";

  const filterId = `tree-filter-${sequence}`;
  const filterLabel = document.createElement("label");
  filterLabel.className = "visually-hidden";
  filterLabel.htmlFor = filterId;
  filterLabel.textContent = "Filter files";
  const filter = document.createElement("input");
  filter.id = filterId;
  filter.type = "search";
  filter.className = "cloudless-input tree-filter";
  filter.placeholder = "Filter";
  filter.autocomplete = "off";
  filter.spellcheck = false;

  const tree = document.createElement("div");
  tree.className = "tree";
  tree.setAttribute("role", "tree");
  tree.setAttribute("aria-label", "Files");

  const empty = document.createElement("p");
  empty.className = "cloudless-help tree-empty";
  empty.hidden = true;

  element.append(filterLabel, filter, tree, empty);

  let source: TreeNode[] = [];
  let query = "";
  /** Folders collapsed in the unfiltered tree, kept for the mount. */
  const collapsed = new Set<string>();
  /** Folders collapsed while the current filter is active; reset whenever the query changes. */
  let filterCollapsed = new Set<string>();
  let cursorPath: string | undefined;
  let unfilteredCursorPath: string | undefined;
  let selectedPath: string | undefined;
  let items: VisibleTreeItem[] = [];
  let shown: TreeNode[] = [];
  let disposed = false;

  const filtering = (): boolean => query.trim() !== "";
  const collapsedNow = (): Set<string> => (filtering() ? filterCollapsed : collapsed);
  const expandedNow = (): Set<string> => {
    const hidden = collapsedNow();
    return new Set([...initialExpandedPaths(shown)].filter((path) => !hidden.has(path)));
  };
  const find = (path: string | undefined) => items.find((item) => item.node.path === path);

  /** Keeps the cursor on a visible row: the nearest visible ancestor, or the first row. */
  const settleCursor = (): void => {
    if (find(cursorPath) !== undefined) return;
    let path = cursorPath;
    while (path !== undefined && path.includes("/")) {
      path = path.slice(0, path.lastIndexOf("/"));
      if (find(path) !== undefined) {
        cursorPath = path;
        return;
      }
    }
    cursorPath = items[0]?.node.path;
  };

  const render = (): void => {
    shown = filterTree(source, query);
    const expanded = expandedNow();
    items = visibleItems(shown, expanded);
    settleCursor();
    const rows = document.createDocumentFragment();
    for (const item of items) rows.append(row(item, expanded));
    tree.replaceChildren(rows);
    empty.hidden = items.length > 0;
    empty.textContent = source.length === 0 ? "No files to show." : "No files match the filter.";
  };

  const row = (item: VisibleTreeItem, expanded: ReadonlySet<string>): HTMLButtonElement => {
    const { node, level } = item;
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "treeitem");
    button.className = node.kind === "folder" ? "tree-row tree-folder-row" : "tree-row tree-document-row";
    button.setAttribute("aria-label", node.name);
    button.setAttribute("aria-level", String(level));
    button.setAttribute("aria-selected", String(selectedPath === node.path));
    button.tabIndex = cursorPath === node.path ? 0 : -1;
    button.dataset.treePath = node.path;
    button.style.setProperty("--tree-level", String(level - 1));
    if (selectedPath === node.path) button.classList.add("selected");
    if (node.kind === "folder") {
      const open = expanded.has(node.path);
      button.setAttribute("aria-expanded", String(open));
      const chevron = document.createElement("span");
      chevron.className = "tree-chevron";
      chevron.setAttribute("aria-hidden", "true");
      chevron.textContent = open ? "▾" : "▸";
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = node.name;
      button.append(chevron, name);
    } else {
      button.dataset.documentKind = node.documentKind;
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = node.name;
      button.append(name);
    }
    return button;
  };

  const focusCursor = (): void => {
    if (cursorPath === undefined) return;
    for (const candidate of tree.querySelectorAll<HTMLElement>("[data-tree-path]")) {
      if (candidate.dataset.treePath === cursorPath) {
        candidate.focus();
        return;
      }
    }
  };

  const toggle = (path: string): void => {
    const set = collapsedNow();
    if (set.has(path)) set.delete(path);
    else set.add(path);
  };

  const moveTo = (path: string | undefined): void => {
    if (path === undefined) return;
    cursorPath = path;
    render();
    focusCursor();
  };

  const move = (delta: number): void => {
    if (items.length === 0) return;
    const current = Math.max(0, items.findIndex((item) => item.node.path === cursorPath));
    moveTo(items[Math.min(items.length - 1, Math.max(0, current + delta))]?.node.path);
  };

  const activate = (item: VisibleTreeItem): void => {
    if (item.node.kind === "folder") {
      toggle(item.node.path);
      moveTo(item.node.path);
    } else {
      options.onSelect(item.node.path);
    }
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const current = find(cursorPath);
    if (current === undefined) return;
    const isOpenFolder = current.node.kind === "folder" && expandedNow().has(current.node.path);
    switch (event.key) {
      case "ArrowDown":
        move(1);
        break;
      case "ArrowUp":
        move(-1);
        break;
      case "Home":
        moveTo(items[0]?.node.path);
        break;
      case "End":
        moveTo(items.at(-1)?.node.path);
        break;
      case "ArrowRight":
        if (current.node.kind !== "folder") return;
        if (isOpenFolder) move(1);
        else activate(current);
        break;
      case "ArrowLeft":
        if (current.node.kind === "folder" && isOpenFolder) activate(current);
        else if (current.parentPath !== undefined) moveTo(current.parentPath);
        else return;
        break;
      case "Enter":
      case " ":
        activate(current);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const onClick = (event: MouseEvent): void => {
    const target = (event.target as Element | null)?.closest<HTMLElement>("[data-tree-path]");
    const item = find(target?.dataset.treePath);
    if (item === undefined) return;
    cursorPath = item.node.path;
    activate(item);
    if (item.node.kind !== "folder") render();
  };

  const onInput = (): void => {
    const wasFiltering = filtering();
    query = filter.value;
    filterCollapsed = new Set();
    if (!wasFiltering && filtering()) unfilteredCursorPath = cursorPath;
    if (wasFiltering && !filtering() && unfilteredCursorPath !== undefined) cursorPath = unfilteredCursorPath;
    render();
  };

  tree.addEventListener("keydown", onKeydown);
  tree.addEventListener("click", onClick);
  filter.addEventListener("input", onInput);
  render();

  return {
    element,
    setTree(nodes) {
      if (disposed) return;
      source = nodes;
      render();
    },
    setSelected(path) {
      if (disposed) return;
      selectedPath = path;
      if (path !== undefined) cursorPath = path;
      render();
    },
    expandAll() {
      if (disposed) return;
      collapsedNow().clear();
      render();
    },
    collapseAll() {
      if (disposed) return;
      const set = collapsedNow();
      for (const path of initialExpandedPaths(shown)) set.add(path);
      render();
    },
    focus() {
      focusCursor();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      tree.removeEventListener("keydown", onKeydown);
      tree.removeEventListener("click", onClick);
      filter.removeEventListener("input", onInput);
      element.remove();
    },
  };
}
