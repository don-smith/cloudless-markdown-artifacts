import {
  adoptPackageStyles,
  boundedLinkLabel,
  createPanelLayout,
  createRememberedState,
  describePackageError,
  formatInternalLink,
  installPackageUiKit,
  isAbortError,
  packageErrorCode,
  typedPackageClient,
  type LinkTarget,
  type PackageMountContext,
  type PackageUnmount,
} from "@cloudless/package-ui-sdk";

import type { PackageContract, Root, UiState } from "./contract.generated";
import { FolderExpansion } from "./folder-expansion";
import { createExpandCollapseButtons } from "./icons";
import { fromTarget, resourceLabel, toTarget } from "./links";
import { ReaderMemory } from "./reader-memory";
import { createReaderView } from "./reader-view";
import { createFolderForm, describeRefusal, mountSettings, type FolderForm } from "./settings";
import {
  createFolderMapping,
  createReaderSource,
  ROOT_INVALID,
  ROOT_NOT_SET,
  ROOT_UNAVAILABLE,
  type DocumentKind,
  type ReaderChange,
  type ReaderTree,
  type TreeNode,
} from "./source";
import { PACKAGE_STYLES } from "./styles";
import { CODE_STYLES } from "./styles/code";
import { DIAGRAM_STYLES } from "./styles/diagrams";
import { READER_STYLES } from "./styles/reader";
import { STORY_STYLES } from "./styles/story";
import { createStoryView } from "./story-view";
import { createTreeView } from "./tree-view";

/** The most the layout, collapsed headings and front matter take of the remembered UI state, in compact JSON bytes. */
const READER_STATE_MAX_BYTES = 16_384;
/** The most the Files tree takes of it, apart from the rest so that neither crowds out the other. */
const FOLDER_TREE_MAX_BYTES = 32_768;
/** The largest remembered UI state this UI sends: both parts in full, and the JSON that joins them. */
const UI_STATE_MAX_BYTES = READER_STATE_MAX_BYTES + FOLDER_TREE_MAX_BYTES + ',"folderTree":'.length;

/** Every listed file's kind, by path. */
function fileKinds(nodes: readonly TreeNode[], into = new Map<string, DocumentKind>()): Map<string, DocumentKind> {
  for (const node of nodes) {
    if (node.kind === "folder") fileKinds(node.children, into);
    else into.set(node.path, node.documentKind);
  }
  return into;
}

/**
 * Mounts the Package UI: the Files panel beside the reader, or the settings view.
 *
 * It returns its unmount synchronously, before the first request answers, so the Shell can take
 * the mount down while a request is still in flight. The panel layout, collapsed headings, the
 * front-matter disclosure and the expanded folders are remembered in the Backend's memory through
 * `markdown-artifacts.ui_state.*`, so they survive a Package switch. The first tree is drawn, and
 * changes are saved, only once what was remembered has loaded.
 *
 * Every listed file and heading has an address, `files/<path>#<heading>` (see `links.ts`). With
 * the Shell's optional `context.links`, a target the Shell delivers opens through `navigate`, each
 * committed document or heading is reported as the current resource, so Shell Back and Forward
 * move between them, relative links are followed through the Shell, and headings offer copy
 * links. Without it, relative links open here and nothing is reported.
 *
 * While a folder is listed, `markdown-artifacts.changed` keeps it current without a Refresh
 * button: the tree is listed again in place when its revision moved, and the open document is
 * read again, keeping its scroll position and collapsed sections, when the change names it. None
 * of this navigates, so it adds no Shell history step. An open document that was removed says so.
 *
 * An HTML file opens as a story (`story-view.ts`): a sandboxed `cloudless-content:` frame over a
 * copy the Backend staged. Its relative links are followed like a Markdown document's, and its
 * content view is closed as soon as anything else takes its place in the main view.
 */
export function mount(context: PackageMountContext): PackageUnmount {
  if (context.view === "settings") return mountSettings(context);

  const client = typedPackageClient<PackageContract>(context.client);
  const source = createReaderSource(context.client);
  const mapping = createFolderMapping(context.client);
  const cleanupKit = installPackageUiKit(context.root);
  const cleanupStyles = adoptPackageStyles(
    context.root,
    PACKAGE_STYLES + CODE_STYLES + DIAGRAM_STYLES + READER_STYLES + STORY_STYLES,
  );

  const files = document.createElement("div");
  files.className = "files cloudless-stack";
  const filesStatus = document.createElement("p");
  filesStatus.className = "cloudless-help files-status";
  const diagnostics = document.createElement("ul");
  diagnostics.className = "files-diagnostics";
  diagnostics.setAttribute("aria-label", "Listing notes");
  diagnostics.hidden = true;

  const view = document.createElement("section");
  view.className = "reader cloudless-stack";
  const loading = document.createElement("p");
  loading.className = "cloudless-help";
  loading.textContent = "Loading…";
  view.append(loading);

  const links = context.links;
  let selected: string | undefined;
  /** The listed files of the current tree. */
  let kinds = new Map<string, DocumentKind>();
  const expansion = new FolderExpansion(() => save());
  const treeView = createTreeView({ expansion, onSelect: (path) => void navigate(path) });
  treeView.element.hidden = true;
  files.append(filesStatus, diagnostics, treeView.element);

  const { expandAll, collapseAll } = createExpandCollapseButtons({
    expandAll: () => treeView.expandAll(),
    collapseAll: () => treeView.collapseAll(),
  });
  expandAll.disabled = true;
  collapseAll.disabled = true;

  const remembered = createRememberedState<UiState>({
    load: async () => (await client.request("markdown-artifacts.ui_state.get", {})).state,
    save: (state) => client.request("markdown-artifacts.ui_state.put", { state }),
    maxBytes: UI_STATE_MAX_BYTES,
  });
  // A layout the person changed before the remembered one arrived wins over it.
  let layoutChanged = false;
  let layoutState: UiState["layout"];
  // Each save replaces the whole remembered state, so none is made before it has loaded.
  let restored = false;
  let unsaved = false;
  const save = (): void => {
    if (!restored) {
      unsaved = true;
      return;
    }
    const state = memory.state(layoutState, READER_STATE_MAX_BYTES);
    const folderTree = expansion.state(FOLDER_TREE_MAX_BYTES);
    remembered.update(folderTree === undefined ? state : { ...state, folderTree });
  };
  const memory = new ReaderMemory(save);
  const reader = createReaderView({
    source,
    memory,
    lookup: (path) => kinds.get(path),
    onOpenLink: (path, fragment) => follow(path, fragment),
    onInternalLink: (href) => links?.follow(href),
    ...(links === undefined
      ? {}
      : {
          onCopyHeading: (path: string, heading: Readonly<{ id: string; text: string }>) =>
            links.copyLink({ target: toTarget(path, heading.id), label: copyLabel(path, heading.text) }),
        }),
  });
  const story = createStoryView({
    source,
    onLink: (path, fragment) => follow(path, fragment),
    onFocusTree: () => treeView.focus(),
    onFragment: (path, fragment) => {
      if (committed === path && story.element.parentElement === view) report(path, fragment);
    },
  });
  /** Shows `nodes` in the main view. A story that is not among them has its view closed. */
  const present = (...nodes: Node[]): void => {
    if (!nodes.includes(story.element) && story.current() !== null) story.close();
    view.replaceChildren(...nodes);
  };
  const layout = createPanelLayout({
    root: context.root,
    left: [{
      id: "files",
      title: "Files",
      content: files,
      defaultWidth: 280,
      minWidth: 180,
      maxWidth: 520,
      actions: [expandAll, collapseAll],
    }],
    main: view,
    onChange: (state) => {
      layoutChanged = true;
      layoutState = state;
      save();
    },
  });

  const pending = new AbortController();
  let unmounted = false;
  let prompt: FolderForm | undefined;
  let currentRoot: Root | undefined;
  /** The revision of the tree shown. */
  let shownRevision: number | undefined;
  /** The open `changed` subscription: resolves with its close, or undefined without one. */
  let changes: Promise<(() => Promise<void>) | undefined> | undefined;
  /** Changes not yet applied, merged. */
  let queued: { revision: number; paths: Set<string>; all: boolean } | undefined;
  let refreshing = false;

  /**
   * Whether the mapped folder's files are known: a navigation waits while they are `pending`, and
   * leaves the first-run prompt or an alert in place when they are `unlisted`.
   */
  let listing: "pending" | "listed" | "unlisted" = "pending";
  const listingWaiters = new Set<() => void>();
  const setListing = (state: typeof listing): void => {
    listing = state;
    for (const wake of [...listingWaiters]) wake();
  };
  const listed = (signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      const check = (): void => {
        if (unmounted || signal.aborted) resolve(false);
        else if (listing !== "pending") resolve(listing === "listed");
        else return;
        listingWaiters.delete(check);
      };
      listingWaiters.add(check);
      signal.addEventListener("abort", check, { once: true });
      check();
    });

  /** The latest navigation; an earlier one that finishes late commits nothing. */
  let navigation = 0;
  /** The file whose presentation is committed in the reader, if any. */
  let committed: string | undefined;
  /** An explicit target is on its way, so the "select a file" hint is not shown. */
  let awaitingTarget = links?.initialTarget != null;

  /** Reports the committed resource to the Shell, or clears it. */
  const report = (path: string | null, fragment?: string): void => {
    if (links === undefined || unmounted) return;
    links.setCurrentResource(path === null ? null : { target: toTarget(path, fragment), label: resourceLabel(path) });
  };

  const heading = (text: string): HTMLHeadingElement => {
    const element = document.createElement("h1");
    element.textContent = text;
    return element;
  };
  const paragraph = (text: string, className?: string): HTMLParagraphElement => {
    const element = document.createElement("p");
    element.textContent = text;
    if (className !== undefined) element.className = className;
    return element;
  };
  const setTreeShown = (shown: boolean): void => {
    treeView.element.hidden = !shown;
    expandAll.disabled = !shown;
    collapseAll.disabled = !shown;
  };

  /** Stops listening for changes. */
  const stopChanges = (): void => {
    const closing = changes;
    changes = undefined;
    queued = undefined;
    void closing?.then((close) => close?.()).catch(() => undefined);
  };

  /** The first-run prompt: no folder is mapped yet. */
  const showFirstRun = (pickerAvailable: boolean): void => {
    stopChanges();
    setListing("unlisted");
    setTreeShown(false);
    diagnostics.hidden = true;
    filesStatus.textContent = "No folder mapped.";
    prompt?.dispose();
    prompt = createFolderForm({
      mapping,
      pickerAvailable,
      onMapped: (root) => {
        prompt?.dispose();
        prompt = undefined;
        showRoot(root);
      },
    });
    present(
      heading("Choose a folder to read"),
      paragraph("Choose a local folder to read. To sync it with your other devices, open Settings after mapping it."),
      prompt.element,
    );
    const navigation = context.navigation;
    if (navigation !== undefined) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "cloudless-control cloudless-control--secondary";
      open.textContent = "Open Settings";
      open.addEventListener("click", () => navigation.openSettings());
      view.append(open);
    }
  };

  const showAlert = (message: string): void => {
    setListing("unlisted");
    setTreeShown(false);
    filesStatus.textContent = "";
    const alert = paragraph(message, "error");
    alert.setAttribute("role", "alert");
    present(alert);
  };

  const fail = (error: unknown): void => {
    if (unmounted || isAbortError(error)) return;
    const code = packageErrorCode(error);
    if (code === ROOT_NOT_SET) {
      void loadRoot();
      return;
    }
    if (code === ROOT_UNAVAILABLE) {
      showAlert("The mapped folder is missing or cannot be read. Reconnect it, or map another folder in Settings.");
      return;
    }
    if (code === ROOT_INVALID) {
      showAlert(describeRefusal(error));
      return;
    }
    showAlert(describePackageError(error));
  };

  const showDiagnostics = (tree: ReaderTree): void => {
    diagnostics.replaceChildren(
      ...tree.diagnostics.map((diagnostic) => {
        const item = document.createElement("li");
        item.className = "cloudless-help";
        item.textContent = diagnostic.message ?? diagnostic.code;
        return item;
      }),
    );
    diagnostics.hidden = tree.diagnostics.length === 0;
  };

  /** The label a heading link is copied with: the file name and the heading. */
  function copyLabel(path: string, text: string): string {
    try {
      return boundedLinkLabel(`${resourceLabel(path)} — ${text}`);
    } catch {
      return resourceLabel(path);
    }
  }

  /** A relative or fragment link: through the Shell when it links, otherwise here. */
  function follow(path: string, fragment: string | undefined): void {
    if (links !== undefined) {
      try {
        links.follow(formatInternalLink({
          packageIdentity: context.package.identity,
          tier: context.package.tier,
          ...toTarget(path, fragment),
        }));
        return;
      } catch {
        // An address too long to format still opens here.
      }
    }
    void navigate(path, fragment);
  }

  /** The mapped folder with nothing selected. */
  function showRootIntro(root: Root): void {
    present(heading(root.path.slice(root.path.lastIndexOf("/") + 1) || root.path), paragraph(root.path, "cloudless-help"));
  }

  /** A target that names no listed file: say so, and leave nothing selected. */
  function showNotFound(path: string | undefined): void {
    selected = undefined;
    committed = undefined;
    treeView.setSelected(undefined);
    const alert = paragraph("This link names a file that is not in the mapped folder. It may have been moved, renamed or removed.", "error");
    alert.setAttribute("role", "alert");
    present(alert);
    if (path !== undefined) view.append(paragraph(path, "cloudless-help document-path"));
    report(null);
  }

  /**
   * Opens the listed file `path`, at heading `fragment` if it has one, selecting it in the tree.
   * Resolves once the reader's presentation is committed, then reports it. A heading of the
   * document already shown is revealed without reading it again. Tree selection, links followed
   * without the Shell, and targets from the Shell all come through here.
   */
  async function navigate(path: string, fragment?: string, signal?: AbortSignal): Promise<void> {
    const ticket = ++navigation;
    const own = signal ?? pending.signal;
    if (listing !== "listed" && !(await listed(own))) return;
    if (ticket !== navigation || own.aborted || unmounted) return;
    const kind = kinds.get(path);
    if (kind === undefined) {
      showNotFound(path);
      return;
    }
    selected = path;
    treeView.setSelected(path);
    if (kind === "html") {
      await openStory(ticket, path, fragment, own);
      return;
    }
    if (committed === path && reader.element.parentElement === view) {
      if (fragment !== undefined) reader.reveal(fragment);
      report(path, fragment !== undefined && reader.hasFragment(fragment) ? fragment : undefined);
      return;
    }
    committed = undefined;
    if (reader.element.parentElement !== view) present(reader.element);
    report(null);
    const outcome = await reader.open(path, kind, { ...(fragment === undefined ? {} : { fragment }), signal: own });
    if (outcome === "superseded" || ticket !== navigation || unmounted) return;
    committed = path;
    report(path, fragment !== undefined && reader.hasFragment(fragment) ? fragment : undefined);
  }

  /** Opens `path` as a story, at `fragment`; `navigate` for an HTML file. */
  async function openStory(ticket: number, path: string, fragment: string | undefined, signal: AbortSignal): Promise<void> {
    if (committed === path && story.element.parentElement === view) {
      if (fragment !== undefined) story.reveal(fragment);
      report(path, fragment);
      return;
    }
    committed = undefined;
    if (story.element.parentElement !== view) present(story.element);
    report(null);
    const outcome = await story.open(path, { ...(fragment === undefined ? {} : { fragment }), signal });
    if (outcome === "superseded" || ticket !== navigation || unmounted) return;
    committed = path;
    report(path, fragment);
  }

  /** The Shell's navigation handler: completes once the target's presentation is committed. */
  async function onNavigate(target: LinkTarget, signal: AbortSignal): Promise<void> {
    awaitingTarget = false;
    const address = fromTarget(target);
    if (address.kind === "file") {
      await navigate(address.path, address.fragment, signal);
      return;
    }
    const ticket = ++navigation;
    if (listing !== "listed" && !(await listed(signal))) return;
    if (ticket !== navigation || signal.aborted || unmounted) return;
    if (address.kind === "invalid") {
      showNotFound(undefined);
      return;
    }
    selected = undefined;
    committed = undefined;
    treeView.setSelected(undefined);
    if (currentRoot !== undefined) showRootIntro(currentRoot);
    view.append(paragraph("Select a file to read it."));
    report(null);
  }

  /** Shows `tree` in the Files panel, keeping its expansion, cursor and filter. */
  function showTree(tree: ReaderTree): void {
    shownRevision = tree.revision;
    filesStatus.textContent = tree.nodes.length === 0 ? "This folder has no files to read." : "";
    kinds = fileKinds(tree.nodes);
    treeView.setTree(tree.nodes);
    setTreeShown(tree.nodes.length > 0);
    showDiagnostics(tree);
  }

  /**
   * Listens for changes before the first listing, so none made after it is missed. A Backend
   * without the subscription still lists; it only does not refresh.
   */
  function listenForChanges(): Promise<unknown> {
    changes ??= source.onChanged(onChange).catch(() => undefined);
    return changes;
  }

  function onChange(change: ReaderChange): void {
    if (unmounted || changes === undefined) return;
    const next = queued ?? { revision: change.revision, paths: new Set<string>(), all: false };
    next.revision = change.revision;
    next.all ||= change.truncated;
    for (const path of change.changedPaths) next.paths.add(path);
    queued = next;
    void applyChanges();
  }

  /** Applies queued changes one at a time, once the tree is listed. */
  async function applyChanges(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      while (queued !== undefined && listing === "listed" && !unmounted) {
        const change = queued;
        queued = undefined;
        await refresh(change);
      }
    } finally {
      refreshing = false;
    }
  }

  /** Brings the tree and the open document up to date with one merged change. */
  async function refresh(change: { revision: number; paths: Set<string>; all: boolean }): Promise<void> {
    if (change.all || change.revision !== shownRevision) {
      let tree: ReaderTree;
      try {
        tree = await source.tree(pending.signal);
      } catch (error) {
        fail(error);
        return;
      }
      if (unmounted || listing !== "listed") return;
      const focused = context.root.activeElement;
      const treeFocused = focused !== null && treeView.element.contains(focused);
      showTree(tree);
      if (treeFocused) treeView.focus();
    }
    // A navigation on its way reads the file anyway.
    const open = committed;
    const storyShown = story.element.parentElement === view;
    if (open === undefined || (reader.element.parentElement !== view && !storyShown)) return;
    const kind = kinds.get(open);
    if (kind === undefined) {
      showRemoved(open);
      return;
    }
    if (storyShown) {
      if (change.all || change.paths.has(open)) await story.open(open, { preserve: true, signal: pending.signal });
      return;
    }
    if (change.all || change.paths.has(open)) {
      await reader.open(open, kind, { preserve: true, signal: pending.signal });
    }
  }

  /** The open document is no longer listed. */
  function showRemoved(path: string): void {
    selected = undefined;
    committed = undefined;
    treeView.setSelected(undefined);
    const notice = paragraph("This file was removed.", "error");
    notice.setAttribute("role", "status");
    present(notice, paragraph(path, "cloudless-help document-path"));
    report(null);
  }

  function showRoot(root: Root): void {
    currentRoot = root;
    setListing("pending");
    filesStatus.textContent = "Loading files…";
    showRootIntro(root);
    void listenForChanges()
      .then(() => Promise.all([source.tree(pending.signal), restoring]))
      .then(([tree]) => {
        if (unmounted) return;
        expansion.open(root.rootId);
        showTree(tree);
        if (selected !== undefined) treeView.setSelected(selected);
        if (selected === undefined && !awaitingTarget) view.append(paragraph("Select a file to read it."));
        setListing("listed");
        void applyChanges();
      })
      .catch(fail);
  }

  async function loadRoot(): Promise<void> {
    try {
      const state = await mapping.get(pending.signal);
      if (unmounted) return;
      if (state.root === null) showFirstRun(state.pickerAvailable);
      else showRoot(state.root);
    } catch (error) {
      fail(error);
    }
  }

  const restoring = remembered.load().then((state) => {
    if (unmounted) return;
    if (!layoutChanged && state?.layout !== undefined) {
      layoutState = state.layout;
      layout.restore(state.layout);
    }
    memory.restore(state);
    expansion.restore(state?.folderTree);
    restored = true;
    reader.applyMemory();
    if (unsaved) save();
  });
  // Registration never navigates by itself: the runtime delivers `initialTarget` to the handler.
  const cleanupNavigate = links?.onNavigate(onNavigate);
  void loadRoot();

  return async () => {
    if (unmounted) return;
    unmounted = true;
    cleanupNavigate?.();
    pending.abort();
    stopChanges();
    setListing("unlisted");
    // Send a pending layout change before the mount goes away, so a Package switch keeps it.
    const saved = remembered.close();
    prompt?.dispose();
    reader.dispose();
    story.dispose();
    treeView.dispose();
    layout.dispose();
    cleanupStyles();
    cleanupKit();
    await saved;
  };
}
