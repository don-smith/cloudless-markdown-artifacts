import type { FolderExpansion } from "./folder-expansion";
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
 * The caller's `FolderExpansion` says which folders are expanded, and hears of each toggle. While a
 * filter is active every matching folder is shown expanded, and toggles, Expand all and Collapse
 * all apply to the filtered view only, so clearing the filter brings back the earlier expansion
 * and cursor. A file revealed meanwhile leaves the filtered view alone, and is shown, with the
 * cursor on it, once the filter is cleared.
 *
 * Only the rows scrolled into view, and a margin around them, are drawn: a mapped folder can list
 * tens of thousands of entries. Two spacers stand in for the rows above and below, each row says
 * where it sits among its siblings (`aria-posinset`, `aria-setsize`), and moving the cursor
 * scrolls its row into view. While the cursor's row is out of view, the first drawn row is the
 * tab stop, and focusing any row moves the cursor there.
 */
export type TreeView = Readonly<{
  /** The filter field and the tree. */
  element: HTMLElement;
  setTree(nodes: TreeNode[]): void;
  /** Marks the open file, leaving every folder as it is. */
  setSelected(path: string | undefined): void;
  /**
   * Marks the listed file `path` as open, expands the folders that contain it, and scrolls its row
   * into view with the cursor on it. It never takes focus from outside the tree.
   */
  reveal(path: string): void;
  expandAll(): void;
  collapseAll(): void;
  /** Moves focus to the tree's current row. */
  focus(): void;
  dispose(): void;
}>;

export type TreeViewOptions = Readonly<{
  /** The unfiltered tree's folders. After changing it from outside, call `setTree`. */
  expansion: FolderExpansion;
  /** Called when a file row is opened. */
  onSelect: (path: string) => void;
}>;

let sequence = 0;

/** The row height before one has been measured, in CSS pixels. */
const FALLBACK_ROW_HEIGHT = 28;
/** Rows drawn above and below the viewport. */
const OVERSCAN = 20;
/** The viewport assumed, in rows, while the tree has no height (hidden, or no layout). */
const UNMEASURED_ROWS = 200;

export function createTreeView(options: TreeViewOptions): TreeView {
  const { expansion } = options;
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
  /** Folders collapsed while the current filter is active; reset whenever the query changes. */
  let filterCollapsed = new Set<string>();
  let cursorPath: string | undefined;
  let unfilteredCursorPath: string | undefined;
  /** A file was revealed while a filter, or a tree without height, kept it from being scrolled to. */
  let revealPending = false;
  let selectedPath: string | undefined;
  let items: VisibleTreeItem[] = [];
  /** Each visible item's index, by path. */
  let indexes = new Map<string, number>();
  /** Each visible item's 1-based place among its siblings, and how many siblings it has. */
  let positions = new Map<string, readonly [number, number]>();
  let expanded: ReadonlySet<string> = new Set();
  let shown: TreeNode[] = [];
  let disposed = false;
  let rowHeight = FALLBACK_ROW_HEIGHT;
  let rowHeightMeasured = false;
  /** The drawn range, `[first, last)`, or null before anything is drawn. */
  let drawn: readonly [number, number] | null = null;

  const filtering = (): boolean => query.trim() !== "";
  const isExpanded = (path: string): boolean => (filtering() ? !filterCollapsed.has(path) : expansion.isExpanded(path));
  const expandedNow = (): Set<string> => new Set([...initialExpandedPaths(shown)].filter(isExpanded));
  const indexOf = (path: string | undefined): number => (path === undefined ? -1 : (indexes.get(path) ?? -1));
  const find = (path: string | undefined): VisibleTreeItem | undefined => items[indexOf(path)];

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

  const viewport = (): number => (tree.clientHeight > 0 ? tree.clientHeight : UNMEASURED_ROWS * rowHeight);

  /** The range of rows to draw for the current scroll position. */
  const windowRange = (): readonly [number, number] => {
    const top = Math.max(0, tree.scrollTop);
    const first = Math.min(items.length, Math.max(0, Math.floor(top / rowHeight) - OVERSCAN));
    const last = Math.min(items.length, Math.ceil((top + viewport()) / rowHeight) + OVERSCAN);
    return [first, Math.max(first, last)];
  };

  const spacer = (rows: number): HTMLElement => {
    const element = document.createElement("div");
    element.className = "tree-spacer";
    element.setAttribute("role", "none");
    element.setAttribute("aria-hidden", "true");
    element.style.setProperty("height", `${rows * rowHeight}px`);
    return element;
  };

  /** Draws the rows in view, replacing what was drawn. */
  const draw = (): void => {
    const range = windowRange();
    drawn = range;
    const [first, last] = range;
    const cursorIndex = indexOf(cursorPath);
    const cursorDrawn = cursorIndex >= first && cursorIndex < last;
    const hadFocus = tree.contains(activeElement());
    const rows = document.createDocumentFragment();
    rows.append(spacer(first));
    for (let index = first; index < last; index += 1) {
      const element = row(items[index]!);
      if (!cursorDrawn && index === first) element.tabIndex = 0;
      rows.append(element);
    }
    rows.append(spacer(items.length - last));
    tree.replaceChildren(rows);
    if (!rowHeightMeasured) measureRowHeight();
    // The focused row was drawn again: keep focus on its replacement.
    if (hadFocus) {
      const replacement = rowElement(cursorPath);
      if (replacement !== undefined) replacement.focus({ preventScroll: true });
    }
  };

  /** Learns the drawn row height once the tree has layout, and redraws if it differs. */
  const measureRowHeight = (): void => {
    const height = tree.querySelector<HTMLElement>(".tree-row")?.getBoundingClientRect().height ?? 0;
    if (height <= 0) return;
    rowHeightMeasured = true;
    if (Math.abs(height - rowHeight) < 0.5) return;
    rowHeight = height;
    draw();
  };

  const activeElement = (): Element | null => {
    const root = tree.getRootNode() as Document | ShadowRoot;
    return root.activeElement ?? null;
  };

  const rowElement = (path: string | undefined): HTMLElement | undefined => {
    if (path === undefined) return undefined;
    for (const candidate of tree.querySelectorAll<HTMLElement>("[data-tree-path]")) {
      if (candidate.dataset.treePath === path) return candidate;
    }
    return undefined;
  };

  /** Each visible item's place among its siblings. */
  const placeAll = (nodes: readonly TreeNode[], into: Map<string, readonly [number, number]>): void => {
    nodes.forEach((node, index) => {
      into.set(node.path, [index + 1, nodes.length]);
      if (node.kind === "folder" && expanded.has(node.path)) placeAll(node.children, into);
    });
  };

  const render = (): void => {
    shown = filterTree(source, query);
    expanded = expandedNow();
    items = visibleItems(shown, expanded);
    indexes = new Map(items.map((item, index) => [item.node.path, index]));
    positions = new Map();
    placeAll(shown, positions);
    settleCursor();
    draw();
    empty.hidden = items.length > 0;
    empty.textContent = source.length === 0 ? "No files to show." : "No files match the filter.";
  };

  /** Scrolls the tree so the row at `index` is in view. */
  const scrollToIndex = (index: number): void => {
    if (index < 0) return;
    const top = index * rowHeight;
    const height = viewport();
    if (top < tree.scrollTop) tree.scrollTop = top;
    else if (top + rowHeight > tree.scrollTop + height) tree.scrollTop = top + rowHeight - height;
  };

  const row = (item: VisibleTreeItem): HTMLButtonElement => {
    const { node, level } = item;
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "treeitem");
    button.className = node.kind === "folder" ? "tree-row tree-folder-row" : "tree-row tree-document-row";
    button.setAttribute("aria-label", node.name);
    button.setAttribute("aria-level", String(level));
    const [position, size] = positions.get(node.path) ?? [1, 1];
    button.setAttribute("aria-posinset", String(position));
    button.setAttribute("aria-setsize", String(size));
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

  /** Draws the rows in view again if they are not the ones drawn. */
  const drawIfMoved = (): void => {
    const [first, last] = windowRange();
    if (drawn === null || first !== drawn[0] || last !== drawn[1]) draw();
  };

  /** Scrolls the cursor's row into view and draws it, once `render` has given the tree its height. */
  const scrollToCursor = (): void => {
    scrollToIndex(indexOf(cursorPath));
    drawIfMoved();
  };

  const focusCursor = (): void => {
    if (cursorPath === undefined) return;
    scrollToCursor();
    rowElement(cursorPath)?.focus({ preventScroll: true });
  };

  /** Scrolls to the revealed file, now or once the tree has a height. */
  const showRevealed = (): void => {
    revealPending = tree.clientHeight === 0;
    scrollToCursor();
  };

  const toggle = (path: string): void => {
    if (!filtering()) expansion.toggle(path);
    else if (!filterCollapsed.delete(path)) filterCollapsed.add(path);
  };

  const moveTo = (path: string | undefined): void => {
    if (path === undefined) return;
    cursorPath = path;
    render();
    focusCursor();
  };

  const move = (delta: number): void => {
    if (items.length === 0) return;
    const current = Math.max(0, indexOf(cursorPath));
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

  /** A drawn row took focus: the cursor follows it, and it becomes the tab stop. */
  const onFocusin = (event: FocusEvent): void => {
    const target = (event.target as Element | null)?.closest<HTMLElement>("[data-tree-path]");
    const path = target?.dataset.treePath;
    if (target == null || path === undefined || path === cursorPath) return;
    cursorPath = path;
    for (const candidate of tree.querySelectorAll<HTMLElement>("[data-tree-path]")) {
      candidate.tabIndex = candidate === target ? 0 : -1;
    }
  };

  const onInput = (): void => {
    const wasFiltering = filtering();
    query = filter.value;
    filterCollapsed = new Set();
    if (!wasFiltering && filtering()) unfilteredCursorPath = cursorPath;
    if (wasFiltering && !filtering() && unfilteredCursorPath !== undefined) cursorPath = unfilteredCursorPath;
    render();
    if (!filtering() && revealPending) showRevealed();
  };

  tree.addEventListener("keydown", onKeydown);
  tree.addEventListener("click", onClick);
  tree.addEventListener("focusin", onFocusin);
  tree.addEventListener("scroll", drawIfMoved, { passive: true });
  filter.addEventListener("input", onInput);
  // The viewport grows when the panel is resized or the tree is first shown.
  const resizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
    if (!rowHeightMeasured) measureRowHeight();
    if (revealPending && !filtering() && tree.clientHeight > 0) showRevealed();
    else drawIfMoved();
  });
  resizes?.observe(tree);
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
    reveal(path) {
      if (disposed) return;
      selectedPath = path;
      expansion.reveal(path);
      if (filtering()) {
        unfilteredCursorPath = path;
        revealPending = true;
        render();
        return;
      }
      const hadFocus = tree.contains(activeElement());
      cursorPath = path;
      render();
      showRevealed();
      // The focused row may have been replaced before the revealed one was drawn.
      if (hadFocus) rowElement(cursorPath)?.focus({ preventScroll: true });
    },
    expandAll() {
      if (disposed) return;
      if (filtering()) filterCollapsed.clear();
      else expansion.expandAll();
      render();
    },
    collapseAll() {
      if (disposed) return;
      if (filtering()) filterCollapsed = initialExpandedPaths(shown);
      else expansion.collapseAll();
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
      tree.removeEventListener("focusin", onFocusin);
      tree.removeEventListener("scroll", drawIfMoved);
      resizes?.disconnect();
      filter.removeEventListener("input", onInput);
      element.remove();
    },
  };
}
