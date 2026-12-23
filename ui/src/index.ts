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
import { mountSettings } from "./settings";
import { PACKAGE_STYLES } from "./styles";

/** The largest remembered UI state this UI sends, in compact JSON bytes. */
export const UI_STATE_MAX_BYTES = 16_384;

const ROOT_NOT_SET = "markdown-artifacts.root_not_set";

/**
 * Mounts the Package UI: the Files panel beside the main view, or the settings view.
 *
 * It returns its unmount synchronously, before the first request answers, so the Shell can take
 * the mount down while a request is still in flight. The panel layout is remembered in the
 * Backend's memory through `markdown-artifacts.ui_state.*`, so it survives a Package switch.
 */
export function mount(context: PackageMountContext): PackageUnmount {
  if (context.view === "settings") return mountSettings(context);

  const client = typedPackageClient<PackageContract>(context.client);
  const cleanupKit = installPackageUiKit(context.root);
  const cleanupStyles = adoptPackageStyles(context.root, PACKAGE_STYLES);

  const files = document.createElement("div");
  files.className = "files";
  const filesHint = document.createElement("p");
  filesHint.className = "cloudless-help";
  files.append(filesHint);

  const view = document.createElement("section");
  view.className = "reader cloudless-stack";
  const loading = document.createElement("p");
  loading.className = "cloudless-help";
  loading.textContent = "Loading…";
  view.append(loading);

  const remembered = createRememberedState<UiState>({
    load: async () => (await client.request("markdown-artifacts.ui_state.get", {})).state,
    save: (state) => client.request("markdown-artifacts.ui_state.put", { state }),
    maxBytes: UI_STATE_MAX_BYTES,
  });
  // A layout the person changed before the remembered one arrived wins over it.
  let layoutChanged = false;
  const layout = createPanelLayout({
    root: context.root,
    left: [{ id: "files", title: "Files", content: files, defaultWidth: 260, minWidth: 180, maxWidth: 480 }],
    main: view,
    onChange: (state) => {
      layoutChanged = true;
      remembered.update({ layout: state });
    },
  });

  const pending = new AbortController();
  let unmounted = false;

  const showEmpty = (): void => {
    filesHint.textContent = "No folder mapped.";
    const heading = document.createElement("h1");
    heading.textContent = "No folder mapped";
    const explanation = document.createElement("p");
    explanation.textContent = "Map a folder on this computer in Settings to read its Markdown files.";
    view.replaceChildren(heading, explanation);
    const navigation = context.navigation;
    if (navigation !== undefined) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "cloudless-control cloudless-control--primary";
      open.textContent = "Open Settings";
      open.addEventListener("click", () => navigation.openSettings());
      view.append(open);
    }
  };

  const showRoot = (root: Root): void => {
    filesHint.textContent = root.path;
    const heading = document.createElement("h1");
    heading.textContent = context.package.displayName;
    const location = document.createElement("p");
    location.textContent = `Reading ${root.path}`;
    view.replaceChildren(heading, location);
  };

  const fail = (error: unknown): void => {
    if (unmounted || isAbortError(error)) return;
    if (packageErrorCode(error) === ROOT_NOT_SET) {
      showEmpty();
      return;
    }
    const alert = document.createElement("p");
    alert.className = "error";
    alert.setAttribute("role", "alert");
    alert.textContent = describePackageError(error);
    view.replaceChildren(alert);
  };

  void remembered.load().then((state) => {
    if (!unmounted && !layoutChanged && state?.layout !== undefined) layout.restore(state.layout);
  });

  void client
    .request("markdown-artifacts.root.get", {}, { signal: pending.signal })
    .then((response) => {
      if (unmounted) return;
      if (response.root === null) showEmpty();
      else showRoot(response.root);
    })
    .catch(fail);

  return async () => {
    if (unmounted) return;
    unmounted = true;
    pending.abort();
    // Send a pending layout change before the mount goes away, so a Package switch keeps it.
    const saved = remembered.close();
    layout.dispose();
    cleanupStyles();
    cleanupKit();
    await saved;
  };
}
