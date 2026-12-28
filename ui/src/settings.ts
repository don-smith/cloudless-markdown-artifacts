import {
  adoptPackageStyles,
  describePackageError,
  installPackageUiKit,
  isAbortError,
  isPackageRequestError,
  packageErrorCode,
  type PackageMountContext,
  type PackageUnmount,
} from "@cloudless/package-ui-sdk";

import type { Root, SyncStatus } from "./contract.generated";
import { privateSync } from "./private-sync";
import { createFolderMapping, ROOT_INVALID, type FolderMapping } from "./source";
import { PACKAGE_STYLES } from "./styles";

/** What each stable refusal means to the person, by error code or `details.reason`. */
const REFUSALS: Readonly<Record<string, string>> = {
  "markdown-artifacts.disconnect_first": "Disconnect sync before unmapping or replacing this folder.",
  not_absolute: "Enter a full path that starts with /.",
  not_found: "No folder exists at that path.",
  not_a_directory: "That path is a file. Choose a folder.",
  not_utf8: "That folder's path cannot be read as text. Choose another folder.",
  unreadable: "That folder cannot be read. Check its permissions.",
  inside_data_directory: "That folder is inside Markdown Artifacts' own data folder. Choose another folder.",
  contains_data_directory: "That folder contains Markdown Artifacts' own data folder. Choose a folder inside it.",
  unsupported_schema:
    "The saved folder mapping was written by a newer version of Markdown Artifacts. Map a folder again, or unmap it.",
  corrupt_record: "The saved folder mapping cannot be read. Map a folder again, or unmap it.",
  "markdown-artifacts.storage_failed": "The folder mapping could not be saved. Try again.",
  "markdown-artifacts.picker_unavailable": "The folder chooser is not available here. Type the folder's path instead.",
  "markdown-artifacts.picker_busy": "A folder chooser is already open.",
  "markdown-artifacts.picker_failed": "The folder chooser failed. Try again, or type the folder's path.",
};

/** A sentence for a failed mapping request: the refusal's reason when it has one. */
export function describeRefusal(error: unknown): string {
  if (isPackageRequestError(error) && error.packageError !== null) {
    const { code, details } = error.packageError;
    const reason = details.reason;
    if (code === ROOT_INVALID && typeof reason === "string" && reason in REFUSALS) return REFUSALS[reason]!;
    if (code in REFUSALS) return REFUSALS[code]!;
  }
  return describePackageError(error);
}

export type FolderForm = Readonly<{ element: HTMLElement; dispose(): void }>;

/**
 * The folder form: "Choose folder…" with the native chooser when this build has one, and a typed
 * path with Save. Used by the settings view and the main view's first-run prompt.
 */
export function createFolderForm(options: {
  mapping: FolderMapping;
  pickerAvailable: boolean;
  onMapped: (root: Root) => void;
}): FolderForm {
  const pending = new AbortController();
  let disposed = false;

  const element = document.createElement("div");
  element.className = "folder-form cloudless-stack";

  const choose = document.createElement("button");
  choose.type = "button";
  choose.className = "cloudless-control cloudless-control--primary";
  choose.textContent = "Choose folder…";
  choose.hidden = !options.pickerAvailable;

  const form = document.createElement("form");
  form.className = "cloudless-field";
  const label = document.createElement("label");
  label.textContent = "Folder path";
  const row = document.createElement("div");
  row.className = "cloudless-inline";
  const input = document.createElement("input");
  input.type = "text";
  input.name = "path";
  input.className = "cloudless-input folder-path";
  input.placeholder = "/home/you/notes";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.required = true;
  label.append(input);
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "cloudless-control cloudless-control--secondary";
  save.textContent = "Save";
  row.append(label, save);
  const help = document.createElement("p");
  help.className = "cloudless-help";
  help.textContent = "This folder stays local unless you choose Sync across my devices in Settings.";
  form.append(row, help);

  const status = document.createElement("p");
  status.className = "cloudless-validation";
  status.setAttribute("role", "alert");
  status.hidden = true;

  element.append(choose, form, status);

  const busy = (value: boolean): void => {
    choose.disabled = value;
    save.disabled = value;
    input.disabled = value;
  };
  const show = (message: string | null): void => {
    status.hidden = message === null;
    status.textContent = message ?? "";
  };
  const mapPath = async (path: string): Promise<void> => {
    const root = await options.mapping.set(path, pending.signal);
    if (!disposed) options.onMapped(root);
  };
  const run = (work: () => Promise<void>): void => {
    busy(true);
    show(null);
    void work()
      .catch((error: unknown) => {
        if (!disposed && !isAbortError(error)) show(describeRefusal(error));
      })
      .finally(() => {
        if (!disposed) busy(false);
      });
  };

  choose.addEventListener("click", () =>
    run(async () => {
      const path = await options.mapping.choose(pending.signal);
      if (path !== null && !disposed) await mapPath(path);
    }),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const path = input.value.trim();
    if (path === "") {
      show("Enter the folder's path.");
      return;
    }
    run(() => mapPath(path));
  });

  return {
    element,
    dispose() {
      if (disposed) return;
      disposed = true;
      pending.abort();
      element.remove();
    },
  };
}

/**
 * Mounts the settings view, which the Shell shows in the Package's Configuration tab: the mapped
 * folder, its sync state, and the local-only mapping controls.
 */
export function mountSettings(context: PackageMountContext): PackageUnmount {
  const cleanupKit = installPackageUiKit(context.root);
  const cleanupStyles = adoptPackageStyles(context.root, PACKAGE_STYLES);
  const mapping = createFolderMapping(context.client);
  const pending = new AbortController();
  let unmounted = false;
  let form: FolderForm | undefined;
  let syncView: AbortController | undefined;

  const page = document.createElement("main");
  page.className = "cloudless-page cloudless-page--readable";
  const header = document.createElement("header");
  header.className = "cloudless-page-header";
  const title = document.createElement("h1");
  title.className = "cloudless-page-title";
  title.textContent = "Folder";
  const subtitle = document.createElement("p");
  subtitle.className = "cloudless-page-subtitle";
  subtitle.textContent = "Read a folder on this computer. Two-way sync with your other devices is optional.";
  header.append(title, subtitle);

  const current = document.createElement("section");
  current.className = "cloudless-section cloudless-stack";
  current.setAttribute("aria-labelledby", "current-folder");
  const currentTitle = document.createElement("h2");
  currentTitle.className = "cloudless-section-title";
  currentTitle.id = "current-folder";
  currentTitle.textContent = "Mapped folder";
  const currentBody = document.createElement("div");
  currentBody.className = "cloudless-stack";
  current.append(currentTitle, currentBody);

  const choose = document.createElement("section");
  choose.className = "cloudless-section cloudless-stack";
  choose.setAttribute("aria-labelledby", "choose-folder");
  const chooseTitle = document.createElement("h2");
  chooseTitle.className = "cloudless-section-title";
  chooseTitle.id = "choose-folder";
  chooseTitle.textContent = "Choose a folder";
  choose.append(chooseTitle);
  choose.hidden = true;

  const loading = document.createElement("p");
  loading.className = "cloudless-help";
  loading.textContent = "Loading…";
  currentBody.append(loading);
  page.append(header, current, choose);
  context.root.append(page);

  const unmapControls = (): HTMLElement => {
    const controls = document.createElement("div");
    controls.className = "cloudless-stack unmap-controls";
    const hint = document.createElement("p");
    hint.className = "cloudless-help";
    hint.textContent = "Unmapping removes the folder from this reader and keeps your files on disk.";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "cloudless-control cloudless-control--secondary";
    clear.textContent = "Unmap folder";
    clear.addEventListener("click", () => {
      clear.disabled = true;
      void mapping
        .clear(pending.signal)
        .then(() => {
          if (!unmounted) showRoot(null);
        })
        .catch((error: unknown) => {
          if (unmounted || isAbortError(error)) return;
          clear.disabled = false;
          const problem = document.createElement("p");
          problem.setAttribute("role", "alert");
          problem.textContent = describeRefusal(error);
          currentBody.querySelector('[role="alert"]')?.remove();
          currentBody.append(problem);
        });
    });
    controls.append(clear, hint);
    return controls;
  };

  function showRoot(root: Root | null, sync?: SyncStatus): void {
    syncView?.abort();
    choose.hidden = false;
    subtitle.hidden = false;
    if (root === null) {
      const none = document.createElement("p");
      none.textContent = "No folder mapped.";
      currentBody.replaceChildren(none);
      return;
    }
    const path = document.createElement("p");
    path.className = "mapped-path";
    path.textContent = root.path;
    syncView = new AbortController();
    const local = document.createElement("div");
    const view = privateSync(context.client, root, syncView.signal, sync, available => {
      choose.hidden = !available;
      subtitle.hidden = !available;
      local.hidden = !available;
      local.replaceChildren(...(available ? [unmapControls()] : []));
    });
    currentBody.replaceChildren(path, view, local);
  }

  function showProblem(message: string, clearable: boolean): void {
    const alert = document.createElement("p");
    alert.className = "cloudless-notice cloudless-notice--danger";
    alert.setAttribute("role", "alert");
    alert.textContent = message;
    currentBody.replaceChildren(alert);
    if (clearable) currentBody.append(unmapControls());
    choose.hidden = !clearable;
  }

  const showForm = (pickerAvailable: boolean): void => {
    form?.dispose();
    form = createFolderForm({ mapping, pickerAvailable, onMapped: (root) => showRoot(root) });
    choose.append(form.element);
  };

  void mapping
    .get(pending.signal)
    .then((state) => {
      if (unmounted) return;
      showRoot(state.root, state.privateSync);
      showForm(state.pickerAvailable);
    })
    .catch((error: unknown) => {
      if (unmounted || isAbortError(error)) return;
      const invalid = packageErrorCode(error) === ROOT_INVALID;
      showProblem(describeRefusal(error), invalid);
      // A stored mapping that cannot be read can still be replaced; the chooser's availability
      // is unknown, so only the typed path is offered.
      if (invalid) showForm(false);
    });

  return () => {
    if (unmounted) return;
    unmounted = true;
    syncView?.abort();
    pending.abort();
    form?.dispose();
    page.remove();
    cleanupStyles();
    cleanupKit();
  };
}
