// @vitest-environment happy-dom
import {
  createFakePackageClient,
  createPackageRequestError,
  createTestMountContext,
} from "@cloudless/package-ui-sdk/testing";
import type { PackageValue } from "@cloudless/package-ui-sdk";
import uiContract from "../../ui-contract.json";
import { describe, expect, it, vi } from "vitest";

import { mount } from "./index";

const ROOT_GET = "markdown-artifacts.root.get";
const ROOT_SET = "markdown-artifacts.root.set";
const ROOT_CLEAR = "markdown-artifacts.root.clear";
const PICKER = "markdown-artifacts.picker.choose";
const ROOT = { rootId: "0123456789abcdef0123456789abcdef", path: "/home/someone/notes" };

type Mapped = { rootId: string; path: string } | null;

function refusal(reason: string): never {
  throw createPackageRequestError({
    packageError: { code: "markdown-artifacts.root_invalid", retryable: false, details: { reason } },
  });
}

function fakeClient(options: {
  root?: Mapped;
  pickerAvailable?: boolean;
  rootGet?: () => PackageValue;
  rootSet?: (path: string) => PackageValue;
} = {}) {
  let root: Mapped = options.root ?? null;
  return createFakePackageClient({
    contract: uiContract,
    requests: {
      [ROOT_GET]: options.rootGet ?? (() => ({ root, pickerAvailable: options.pickerAvailable ?? true })),
      [ROOT_SET]: (payload) => {
        const { path } = payload as { path: string };
        if (options.rootSet !== undefined) return options.rootSet(path);
        root = { rootId: ROOT.rootId, path };
        return { root };
      },
      [ROOT_CLEAR]: () => {
        root = null;
        return {};
      },
    },
    subscriptions: { [PICKER]: () => undefined },
  });
}

function setup(client: ReturnType<typeof fakeClient>) {
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const sheetsBefore = root.adoptedStyleSheets.length;
  const unmount = mount(createTestMountContext({ root, client: client.client, view: "settings" }));
  return { root, unmount, sheetsBefore };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

const button = (root: ShadowRoot, name: string) =>
  [...root.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

function type(root: ShadowRoot, path: string): void {
  const input = root.querySelector<HTMLInputElement>('input[name="path"]')!;
  input.value = path;
  root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

const progress = { synced: 128, remaining: 385, largeImages: 0, largeDocuments: 0, ignored: 0, skipped: 0, conflicts: 0, unavailable: 0, failed: 0 };

describe("settings view", () => {
  it("shows settled files and exclusion reasons without exposing scan counters or remap controls", async () => {
    const privateSync = { active: true, scopeId: "a".repeat(64), recovery: "/private/recovery", message: "Checked 128 of 1045", progress: { ...progress, synced: 11022, remaining: 0, largeImages: 45, largeDocuments: 2 } };
    const { root, unmount } = setup(fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: true, privateSync }) }));
    await settle();
    expect(root.textContent).toContain("Up to date");
    expect(root.textContent).toContain("11,022 files synced");
    expect(root.textContent).not.toContain("Checked");
    expect(root.textContent).not.toContain("0 failed");
    expect(root.querySelector("progress")?.hidden).toBe(true);
    const details = [...root.querySelectorAll("details")];
    expect(details.find(d => d.textContent.includes("47 files excluded"))?.textContent).toContain("45 images");
    expect(details.find(d => d.textContent.includes("47 files excluded"))?.textContent).toContain("2 documents");
    expect(details.find(d => d.textContent.includes(privateSync.scopeId))?.open).toBe(false);
    expect(button(root, "Refresh sync status")).toBeUndefined();
    expect(button(root, "Unmap folder")).toBeUndefined();
    expect(button(root, "Choose folder…")?.closest("section")?.hidden).toBe(true);
    await unmount();
  });
  it("loads ignored files only on expansion and pages relative paths separately from exclusions", async () => {
    const active = { active: true, scopeId: "b".repeat(64), message: "Syncing", recovery: "/recovery",
      progress: { ...progress, ignored: 1, largeImages: 1, protectedRule: "drafts/.gitignore" } };
    const client = createFakePackageClient({ contract: uiContract, requests: {
      [ROOT_GET]: () => ({ root: ROOT, pickerAvailable: true, privateSync: active }),
      "markdown-artifacts.sync.ignored": payload => {
        const { group, after } = payload as { group?: string; after?: string };
        return { rules: 2, links: 1, unsupported: 1, partial: false,
          paths: group ? [after ? "notes/draft.md" : "another.md"] : [], more: !!group && !after };
      },
    }});
    const { root, unmount } = setup(client);
    await settle();
    expect(root.textContent).toContain("1 file excluded");
    expect(root.textContent).toContain("kept local rules for drafts/.gitignore");
    expect(client.calls.some(c => c.operation.endsWith(".ignored"))).toBe(false);
    const expand = async (label: string) => {
      const box = [...root.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent.includes(label))!;
      box.open = true;
      box.dispatchEvent(new Event("toggle"));
      await settle();
    };
    await expand("Ignored files");
    expect(root.textContent).toContain("4 files ignored");
    expect(root.textContent).not.toContain("another.md");
    await expand("Folder rules");
    expect(root.textContent).toContain("another.md");
    button(root, "Show more")!.click();
    await settle();
    expect(root.textContent).toContain("notes/draft.md");
    expect(button(root, "Show more")).toBeUndefined();
    await unmount();
  });
  it("explains a growing total and keeps settings open across updates and failures", async () => {
    vi.useFakeTimers();
    const active = { active: true, scopeId: "b".repeat(64), message: "Syncing", recovery: "/recovery", progress };
    let next = { ...progress, synced: 160, remaining: 800 };
    const client = createFakePackageClient({ contract: uiContract, requests: {
      [ROOT_GET]: () => ({ root: ROOT, pickerAvailable: true, privateSync: active }),
      "markdown-artifacts.sync.status": () => ({ ...active, progress: next }),
    }});
    const { root, unmount } = setup(client);
    try {
      await settle();
      const settings = [...root.querySelectorAll("details")].find(d => d.textContent.includes("Sync settings"))!;
      settings.open = true;
      await vi.advanceTimersByTimeAsync(3100);
      expect(root.textContent).toContain("160 of 960 files");
      expect(root.querySelector('[role="status"]')?.textContent).toContain("more files");
      next = { ...next, failed: 1, conflicts: 2 };
      await vi.advanceTimersByTimeAsync(3100);
      expect(root.textContent).toContain("1 file failed");
      expect(root.textContent).toContain("2 conflicts");
      expect(root.textContent).not.toContain("Up to date");
      expect(root.contains(settings) && settings.open).toBe(true);
    } finally {
      await unmount();
      vi.useRealTimers();
    }
  });
  it("only connects the displayed folder to a discovered scope after confirmation", async () => {
    const scopeId = "a".repeat(64);
    const status = { active: false, scopeId: null, message: "Local only", recovery: "/private/recovery" };
    const client = createFakePackageClient({ contract: uiContract, requests: {
      [ROOT_GET]: () => ({ root: ROOT, pickerAvailable: false }),
      "markdown-artifacts.sync.status": () => status,
      "markdown-artifacts.sync.discover": () => ({ scopes: [scopeId], next: null }),
      "markdown-artifacts.sync.connect": () => ({ ...status, active: true, scopeId, message: "Starting" }),
      "markdown-artifacts.sync.disconnect": () => status,
    }});
    const { root, unmount } = setup(client);
    await settle();
    button(root, "Sync across my devices")!.click();
    await settle();
    expect(root.textContent).toContain(scopeId.slice(0, 12));
    expect(root.textContent).toContain(ROOT.path);
    expect(root.textContent).toContain("deletions");
    expect(client.calls.at(-1)!.operation).toBe("markdown-artifacts.sync.discover");
    button(root, "Connect to this synced folder")!.click();
    await settle();
    expect(client.calls.at(-1)!.payload).toEqual({ rootId: ROOT.rootId, scopeId });
    expect(button(root, "Unmap folder")).toBeUndefined();
    button(root, "Disconnect")!.click();
    await settle();
    expect(client.calls.at(-1)!.operation).toBe("markdown-artifacts.sync.disconnect");
    expect(root.textContent).toContain("Local only");
    expect(button(root, "Unmap folder")).toBeDefined();
    expect(root.textContent).toContain(ROOT.path);
    await unmount();
  });
  it("offers first-device setup without enabling it and refreshes progress until unmount", async () => {
    vi.useFakeTimers();
    const status = { active: false, scopeId: null, message: "Local only", recovery: "/private/recovery" };
    const active = { ...status, active: true, scopeId: "b".repeat(64), message: "Starting" };
    let connected = false;
    const client = createFakePackageClient({ contract: uiContract, requests: {
      [ROOT_GET]: () => ({ root: ROOT, pickerAvailable: false }),
      "markdown-artifacts.sync.status": () => connected ? { ...active, progress } : status,
      "markdown-artifacts.sync.discover": () => ({ scopes: [], next: null }),
      "markdown-artifacts.sync.connect": () => { connected = true; return active; },
    }});
    const { root, unmount } = setup(client);
    try {
      await settle();
      button(root, "Sync across my devices")!.click();
      await settle();
      expect(root.textContent).toContain("first device");
      expect(root.textContent).toContain("deletions");
      expect(client.calls.some(c => c.operation.endsWith(".connect"))).toBe(false);
      button(root, "Start syncing this folder")!.click();
      await settle();
      expect(client.calls.at(-1)!.payload).toEqual({ rootId: ROOT.rootId, scopeId: null });
      await vi.advanceTimersByTimeAsync(3100);
      expect(root.textContent).toContain("128 of 513 files");
      expect(root.textContent).toContain("385 remaining");
      expect(root.querySelector("progress")?.value).toBe(128);
      expect(root.querySelector("progress")?.max).toBe(513);
    } finally {
      await unmount();
      const count = client.calls.length;
      await vi.advanceTimersByTimeAsync(6000);
      vi.useRealTimers();
      expect(client.calls).toHaveLength(count);
    }
  });
  it("maps the folder the native chooser returns", async () => {
    const client = fakeClient();
    const { root, unmount, sheetsBefore } = setup(client);
    await settle();

    expect(root.querySelector("h1")?.textContent).toBe("Folder");
    expect(root.textContent).toContain("No folder mapped.");
    expect(root.querySelector(".cloudless-panel-side")).toBeNull();
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore + 2);

    button(root, "Choose folder…")!.click();
    await settle();
    expect(button(root, "Choose folder…")!.disabled).toBe(true);
    await client.emit(PICKER, { path: "/home/someone/chosen" });
    await settle();

    expect(client.calls.map(({ operation }) => operation)).toEqual([ROOT_GET, PICKER, ROOT_SET]);
    expect(client.calls[2]!.payload).toEqual({ path: "/home/someone/chosen" });
    expect(root.querySelector(".mapped-path")?.textContent).toBe("/home/someone/chosen");
    expect(button(root, "Choose folder…")!.disabled).toBe(false);

    await unmount();
    await unmount();
    expect(root.childElementCount).toBe(0);
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore);
  });

  it("maps nothing when the chooser is cancelled", async () => {
    const client = fakeClient();
    const { root, unmount } = setup(client);
    await settle();

    button(root, "Choose folder…")!.click();
    await settle();
    await client.emit(PICKER, { cancelled: true });
    await settle();

    expect(client.calls.map(({ operation }) => operation)).toEqual([ROOT_GET, PICKER]);
    expect(root.textContent).toContain("No folder mapped.");
    expect(root.querySelector('[role="alert"]:not([hidden])')).toBeNull();
    await unmount();
  });

  it("explains a chooser failure", async () => {
    const client = fakeClient();
    const { root, unmount } = setup(client);
    await settle();

    button(root, "Choose folder…")!.click();
    await settle();
    client.terminate(PICKER, createPackageRequestError({
      packageError: { code: "markdown-artifacts.picker_busy", retryable: true },
    }));
    await settle();

    expect(root.querySelector('.folder-form [role="alert"]')?.textContent).toBe("A folder chooser is already open.");
    await unmount();
  });

  it("hides Choose folder… when this build has no chooser", async () => {
    const { root, unmount } = setup(fakeClient({ pickerAvailable: false }));
    await settle();

    expect(button(root, "Choose folder…")!.hidden).toBe(true);
    expect(root.querySelector('input[name="path"]')).not.toBeNull();
    await unmount();
  });

  it("maps a typed path, and explains a refusal by its reason", async () => {
    const client = fakeClient({
      rootSet: (path) => (path === "/missing" ? refusal("not_found") : { root: { rootId: ROOT.rootId, path } }),
    });
    const { root, unmount } = setup(client);
    await settle();

    const label = root.querySelector("label")!;
    expect(label.textContent).toContain("Folder path");
    expect(label.querySelector('input[name="path"]')).not.toBeNull();

    type(root, "/missing");
    await settle();
    const alert = root.querySelector<HTMLElement>('.folder-form [role="alert"]')!;
    expect(alert.textContent).toBe("No folder exists at that path.");
    expect(root.textContent).toContain("No folder mapped.");

    type(root, "  /home/someone/typed  ");
    await settle();
    expect(client.calls.at(-1)!.payload).toEqual({ path: "/home/someone/typed" });
    expect(root.querySelector(".mapped-path")?.textContent).toBe("/home/someone/typed");
    expect(alert.hidden).toBe(true);
    await unmount();
  });

  it("asks for a path before saving an empty one", async () => {
    const client = fakeClient();
    const { root, unmount } = setup(client);
    await settle();

    type(root, "   ");
    await settle();

    expect(root.querySelector('.folder-form [role="alert"]')?.textContent).toBe("Enter the folder's path.");
    expect(client.calls.map(({ operation }) => operation)).toEqual([ROOT_GET]);
    await unmount();
  });

  it("shows the mapped folder and clears it", async () => {
    const client = fakeClient({ root: ROOT });
    const { root, unmount } = setup(client);
    await settle();

    expect(root.querySelector(".mapped-path")?.textContent).toBe(ROOT.path);
    expect(root.textContent).toContain("keeps your files");
    button(root, "Unmap folder")!.click();
    await settle();

    expect(client.calls.map(({ operation }) => operation)).toEqual([ROOT_GET, ROOT_CLEAR]);
    expect(root.textContent).toContain("No folder mapped.");
    expect(button(root, "Unmap folder")).toBeUndefined();
    await unmount();
  });

  it("explains a stored mapping it cannot read, and lets it be cleared or replaced", async () => {
    const client = fakeClient({ rootGet: () => refusal("unsupported_schema") });
    const { root, unmount } = setup(client);
    await settle();

    expect(root.querySelector('.cloudless-notice[role="alert"]')?.textContent).toContain("newer version");
    expect(button(root, "Unmap folder")).toBeDefined();
    expect(button(root, "Choose folder…")!.hidden).toBe(true);
    expect(root.querySelector('input[name="path"]')).not.toBeNull();
    await unmount();
  });
});
