import {
  adoptPackageStyles,
  createPanelLayout,
  createRememberedState,
  describePackageError,
  installPackageUiKit,
  isAbortError,
  packageErrorCode,
  typedPackageClient,
  type PackageMountContext,
  type PackageUnmount,
} from "@cloudless/package-ui-sdk";

import type { PackageContract, Root, UiState } from "./contract.generated";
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
  type ReaderTree,
  type TreeNode,
} from "./source";
import { PACKAGE_STYLES } from "./styles";
import { CODE_STYLES } from "./styles/code";
import { DIAGRAM_STYLES } from "./styles/diagrams";
import { READER_STYLES } from "./styles/reader";
import { createTreeView } from "./tree-view";

/** The largest remembered UI state this UI sends, in compact JSON bytes. */
export const UI_STATE_MAX_BYTES = 16_384;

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
 * the mount down while a request is still in flight. The panel layout, collapsed headings and the
 * front-matter disclosure are remembered in the Backend's memory through
 * `markdown-artifacts.ui_state.*`, so they survive a Package switch.
 */
export function mount(context: PackageMountContext): PackageUnmount {
  if (context.view === "settings") return mountSettings(context);

  const client = typedPackageClient<PackageContract>(context.client);
  const source = createReaderSource(context.client);
  const mapping = createFolderMapping(context.client);
  const cleanupKit = installPackageUiKit(context.root);
  const cleanupStyles = adoptPackageStyles(context.root, PACKAGE_STYLES + CODE_STYLES + DIAGRAM_STYLES + READER_STYLES);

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

  let selected: string | undefined;
  /** The listed files of the current tree. */
  let kinds = new Map<string, DocumentKind>();
  const select = (path: string, fragment?: string): void => {
    selected = path;
    treeView.setSelected(path);
    showDocument(path, fragment);
  };
  const treeView = createTreeView({ onSelect: (path) => select(path) });
  treeView.element.hidden = true;
  files.append(filesStatus, diagnostics, treeView.element);

  const action = (label: string, run: () => void): HTMLButtonElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cloudless-control cloudless-control--secondary files-action";
    button.textContent = label;
    button.disabled = true;
    button.addEventListener("click", run);
    return button;
  };
  const expandAll = action("Expand all", () => treeView.expandAll());
  const collapseAll = action("Collapse all", () => treeView.collapseAll());

  const remembered = createRememberedState<UiState>({
    load: async () => (await client.request("markdown-artifacts.ui_state.get", {})).state,
    save: (state) => client.request("markdown-artifacts.ui_state.put", { state }),
    maxBytes: UI_STATE_MAX_BYTES,
  });
  // A layout the person changed before the remembered one arrived wins over it.
  let layoutChanged = false;
  let layoutState: UiState["layout"];
  const save = (): void => {
    remembered.update(memory.state(layoutState, UI_STATE_MAX_BYTES));
  };
  const memory = new ReaderMemory(save);
  const reader = createReaderView({
    source,
    memory,
    lookup: (path) => kinds.get(path),
    onOpenLink: (path, fragment) => select(path, fragment),
    onInternalLink: (href) => context.links?.follow(href),
  });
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

  /** The first-run prompt: no folder is mapped yet. */
  const showFirstRun = (pickerAvailable: boolean): void => {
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
    view.replaceChildren(
      heading("Choose a folder to read"),
      paragraph("Markdown Artifacts lists a folder on this computer and reads its Markdown files. It never changes the folder."),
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
    setTreeShown(false);
    filesStatus.textContent = "";
    const alert = paragraph(message, "error");
    alert.setAttribute("role", "alert");
    view.replaceChildren(alert);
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

  function showDocument(path: string, fragment?: string): void {
    const kind = kinds.get(path);
    if (kind === undefined) return;
    if (reader.element.parentElement !== view) view.replaceChildren(reader.element);
    void reader.open(path, kind, fragment === undefined ? {} : { fragment });
  }

  function showRoot(root: Root): void {
    filesStatus.textContent = "Loading files…";
    view.replaceChildren(heading(root.path.slice(root.path.lastIndexOf("/") + 1) || root.path), paragraph(root.path, "cloudless-help"));
    void source
      .tree(pending.signal)
      .then((tree) => {
        if (unmounted) return;
        filesStatus.textContent = tree.nodes.length === 0 ? "This folder has no files to read." : "";
        kinds = fileKinds(tree.nodes);
        treeView.setTree(tree.nodes);
        if (selected !== undefined) treeView.setSelected(selected);
        setTreeShown(tree.nodes.length > 0);
        showDiagnostics(tree);
        if (selected === undefined) view.append(paragraph("Select a file to read it."));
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

  void remembered.load().then((state) => {
    if (unmounted) return;
    if (!layoutChanged && state?.layout !== undefined) {
      layoutState = state.layout;
      layout.restore(state.layout);
    }
    memory.restore(state);
    reader.applyMemory();
  });
  void loadRoot();

  return async () => {
    if (unmounted) return;
    unmounted = true;
    pending.abort();
    // Send a pending layout change before the mount goes away, so a Package switch keeps it.
    const saved = remembered.close();
    prompt?.dispose();
    reader.dispose();
    treeView.dispose();
    layout.dispose();
    cleanupStyles();
    cleanupKit();
    await saved;
  };
}
