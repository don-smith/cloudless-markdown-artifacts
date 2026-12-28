import { describePackageError, isAbortError, typedPackageClient, type PackageClient } from "@cloudless/package-ui-sdk";
import type { PackageContract, Root, SyncStatus } from "./contract.generated";

const count = new Intl.NumberFormat("en-US");
function quantity(n: number, noun: string): string {
  return `${count.format(n)} ${noun}${n === 1 ? "" : "s"}`;
}

function text(message: string, style = "cloudless-help"): HTMLParagraphElement {
  const node = document.createElement("p");
  node.className = style;
  node.textContent = message;
  return node;
}

function details(label: string, ...children: HTMLElement[]): HTMLDetailsElement {
  const box = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = label;
  box.append(summary, ...children);
  return box;
}

// Inspecting ignored directories is deliberately separate from polling status.
function ignoredFiles(client: ReturnType<typeof typedPackageClient<PackageContract>>, rootId: string, signal: AbortSignal): HTMLDetailsElement {
  const body = document.createElement("div");
  const box = details("Ignored files · View files", body);
  const title = box.querySelector("summary")!;
  const labels = { rules: "Folder rules", unsupported: "Unsupported file types", links: "Symbolic links" };
  type Group = keyof typeof labels;
  let revision = 0;
  const failure = (error: unknown, target: HTMLElement): void => {
    if (signal.aborted || isAbortError(error)) return;
    const message = text(`${describePackageError(error)} Close and reopen Ignored files to try again.`);
    message.setAttribute("role", "alert");
    target.replaceChildren(message);
  };
  function groupView(group: Group, count: number) {
    const list = document.createElement("ul");
    const more = document.createElement("button");
    more.type = "button";
    more.className = "cloudless-control cloudless-control--secondary";
    more.textContent = "Show more";
    const status = text("");
    const panel = details(`${labels[group]} · ${quantity(count, "file")}`, list, status);
    let after: string | undefined;
    let started = false;
    const load = async () => {
      started = true;
      more.disabled = true;
      status.textContent = "Loading paths…";
      try {
        const page = await client.request("markdown-artifacts.sync.ignored", { rootId, group, ...(after ? { after } : {}) }, { signal });
        for (const path of page.paths) {
          const li = document.createElement("li");
          li.textContent = path;
          list.append(li);
          after = path;
        }
        status.textContent = list.childElementCount ? "" : "No matching paths remain.";
        if (!page.more) more.remove();
        else { panel.append(more); more.disabled = false; }
      } catch (error) { more.remove(); failure(error, status); }
    };
    panel.addEventListener("toggle", () => { if (panel.open && !started) void load(); });
    more.addEventListener("click", () => void load());
    return panel;
  }
  box.addEventListener("toggle", () => {
    const current = ++revision;
    if (!box.open) { body.replaceChildren(); return; }
    body.replaceChildren(text("Checking this folder…"));
    void client.request("markdown-artifacts.sync.ignored", { rootId }, { signal }).then(page => {
      if (current !== revision || signal.aborted) return;
      const total = page.rules + page.unsupported + page.links;
      title.textContent = `${page.partial ? "At least " : ""}${quantity(total, "file")} ignored · View files`;
      body.replaceChildren(text("On this device. Version-control folders are not counted."));
      if (page.partial) body.append(text("Some paths could not be checked. Counts are incomplete."));
      for (const group of Object.keys(labels) as Group[]) {
        if (page[group]) body.append(groupView(group, page[group]));
      }
    }).catch((error: unknown) => { if (current === revision) failure(error, body); });
  });
  return box;
}

/** Update views in place so polling never closes a disclosure or steals focus. */
function progressView(section: HTMLElement, disconnect: HTMLButtonElement, ignored: HTMLDetailsElement) {
  const heading = document.createElement("strong");
  const numbers = text("");
  const summary = document.createElement("div");
  summary.setAttribute("role", "status");
  summary.append(heading, numbers);
  const bar = document.createElement("progress");
  bar.setAttribute("aria-label", "File sync progress");
  const warning = text("");
  const reasons = document.createElement("ul");
  const exclusions = details("", reasons);
  const id = text("", "mapped-path");
  const recovery = text("", "mapped-path");
  const settings = details("Sync settings", id,
    text("To connect another linked device, map a separate folder there and choose Sync across my devices. Match the folder ID above."),
    recovery,
    text("Disconnect stops sync on this device. It keeps your files on every device and leaves this folder mapped."), disconnect);
  section.replaceChildren(summary, bar, warning, exclusions, ignored, settings);

  let previousTotal: number | undefined;
  return (value: SyncStatus): void => {
    id.textContent = value.scopeId ? `Folder ID: ${value.scopeId}` : "Preparing folder ID…";
    recovery.textContent = `Recovery copies: ${value.recovery}`;
    const p = value.progress;
    if (!p) {
      previousTotal = undefined;
      heading.textContent = value.message;
      numbers.hidden = warning.hidden = exclusions.hidden = bar.hidden = true;
      return;
    }
    const total = p.synced + p.remaining;
    const busy = p.remaining > 0;
    const growing = previousTotal !== undefined && total > previousTotal;
    previousTotal = total;
    const needsAttention = p.failed + p.skipped + p.conflicts > 0 || !!p.protectedRule;
    heading.textContent = needsAttention ? "Sync needs attention" : p.unavailable && p.unavailable === p.remaining
      ? "Waiting for a linked device" : busy ? "Syncing across your devices" : "Up to date";
    bar.hidden = !busy;
    bar.max = Math.max(total, 1);
    bar.value = p.synced;
    numbers.hidden = false;
    numbers.textContent = busy
      ? `${count.format(p.synced)} of ${quantity(total, "file")} · ${count.format(p.remaining)} remaining · ${Math.min(99, Math.round(100 * p.synced / total))}%`
      : `${quantity(p.synced, "file")} synced`;
    if (busy && growing) numbers.textContent += " · Found more files";
    const warnings = [];
    if (p.protectedRule) warnings.push(`Sync paused. This device kept local rules for ${p.protectedRule} to protect files. Review the rules and move private files outside this folder before allowing them to sync.`);
    if (p.failed) warnings.push(`${quantity(p.failed, "file")} failed to download.`);
    if (p.unavailable) warnings.push(`${quantity(p.unavailable, "file")} unavailable. Keep your other device online.`);
    if (p.skipped) warnings.push(`${quantity(p.skipped, "file")} could not be read or updated safely.`);
    if (p.conflicts) warnings.push(`${quantity(p.conflicts, "conflict")}. See Cloudless Conflicts in this folder.`);
    warning.textContent = warnings.join(" ");
    warning.hidden = !warnings.length;
    const excluded = p.largeImages + p.largeDocuments;
    exclusions.hidden = excluded === 0;
    if (excluded) {
      exclusions.querySelector("summary")!.textContent = `${quantity(excluded, "file")} excluded · View reasons`;
      const items: string[] = [];
      if (p.largeImages) items.push(`${quantity(p.largeImages, "image")} over 180 KB`);
      if (p.largeDocuments) items.push(`${quantity(p.largeDocuments, "document")} over 10 MiB`);
      reasons.replaceChildren(...items.map(item => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      }));
    }
  };
}

/** Confirmation and progress belong to this mapping, not the lifetime of Settings. */
export function privateSync(packageClient: PackageClient, root: Root, signal: AbortSignal, initial: SyncStatus | undefined,
  setLocalControls: (available: boolean) => void): HTMLElement {
  const client = typedPackageClient<PackageContract>(packageClient);
  const target = { rootId: root.rootId };
  const section = document.createElement("div");
  section.className = "folder-sync cloudless-stack";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  const stopPolling = (): void => {
    clearTimeout(timer);
    revision++;
  };
  signal.addEventListener("abort", stopPolling, { once: true });
  const status = (): Promise<SyncStatus> => client.request("markdown-artifacts.sync.status", target, { signal });
  const action = (label: string, work: () => Promise<void> | void): HTMLButtonElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cloudless-control cloudless-control--secondary";
    button.textContent = label;
    button.addEventListener("click", () => {
      stopPolling();
      for (const control of section.querySelectorAll("button")) control.disabled = true;
      void Promise.resolve(work()).catch((error: unknown) => {
        if (signal.aborted || isAbortError(error)) return;
        const problem = text(describePackageError(error));
        problem.setAttribute("role", "alert");
        section.replaceChildren(problem, action("Try again", async () => show(await status())));
      }).finally(() => {
        for (const control of section.querySelectorAll("button")) control.disabled = false;
      });
    });
    return button;
  };
  const connect = async (scopeId: string | null): Promise<void> => {
    show(await client.request("markdown-artifacts.sync.connect", { ...target, scopeId }, { signal }));
  };
  const setup = async (after?: string): Promise<void> => {
    setLocalControls(false);
    section.replaceChildren(text("Looking for folders on your linked devices…"));
    const current = await status();
    if (signal.aborted) return;
    if (current.active) return show(current);
    const page = await client.request("markdown-artifacts.sync.discover", after ? { after } : {}, { signal });
    if (signal.aborted) return;
    section.replaceChildren(
      text("Sync works both ways between your linked devices in this workspace. Edits and deletions apply on every connected device."),
      text("Existing supported files, including hidden files, are included unless ignored. Use a separate folder on each device."),
      text(".gitignore and .ignore files sync too. Review these rules before connecting a folder that already contains files."),
      details("Conflicts and recovery", text("Conflicting edits stay in Cloudless Conflicts."), text(`Recovery copies: ${current.recovery}`, "mapped-path")),
    );
    if (page.scopes.length) {
      section.append(text("Already syncing on another device? Match the ID in its Sync settings. Connect an empty folder here to receive its files."));
      for (const scope of page.scopes) {
        section.append(text(`Folder ID: ${scope}`, "mapped-path"), action("Connect to this synced folder", () => connect(scope)));
      }
    } else {
      section.append(text("No synced folders found yet. If you started sync on another device, keep it online and check again."));
    }
    const next = page.next;
    if (next) section.append(action("More folders", () => setup(next)));
    section.append(action("Check again", () => setup()),
      text("Is this the first device for this folder? Start here, then connect to it on your other devices."),
      action("Start syncing this folder", () => connect(null)), action("Cancel", () => show(current)));
  };
  function show(current?: SyncStatus): void {
    if (signal.aborted) return;
    stopPolling();
    setLocalControls(!current?.active);
    if (!current?.active) {
      section.replaceChildren(text("Local only"), action("Sync across my devices", () => setup()));
      return;
    }
    const update = progressView(section,
      action("Disconnect", async () => show(await client.request("markdown-artifacts.sync.disconnect", target, { signal }))),
      ignoredFiles(client, root.rootId, signal));
    update(current);
    const problem = text("");
    problem.setAttribute("role", "alert");
    problem.hidden = true;
    section.append(problem);
    const active = revision;
    const poll = async (): Promise<void> => {
      try {
        const value = await status();
        if (active !== revision) return;
        if (!value.active) return show(value);
        problem.hidden = true;
        update(value);
      } catch (error) {
        if (active !== revision || isAbortError(error)) return;
        problem.textContent = `Status may be out of date. ${describePackageError(error)}`;
        problem.hidden = false;
      }
      timer = setTimeout(() => void poll(), 3000);
    };
    timer = setTimeout(() => void poll(), 3000);
  }
  show(initial);
  return section;
}
