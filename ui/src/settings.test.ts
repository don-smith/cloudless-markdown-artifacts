// @vitest-environment happy-dom
import {
  createFakePackageClient,
  createPackageRequestError,
  createTestMountContext,
} from "@cloudless/package-ui-sdk/testing";
import type { PackageValue } from "@cloudless/package-ui-sdk";
import uiContract from "../../ui-contract.json";
import { describe, expect, it } from "vitest";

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

describe("settings view", () => {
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
    button(root, "Clear")!.click();
    await settle();

    expect(client.calls.map(({ operation }) => operation)).toEqual([ROOT_GET, ROOT_CLEAR]);
    expect(root.textContent).toContain("No folder mapped.");
    expect(button(root, "Clear")).toBeUndefined();
    await unmount();
  });

  it("explains a stored mapping it cannot read, and lets it be cleared or replaced", async () => {
    const client = fakeClient({ rootGet: () => refusal("unsupported_schema") });
    const { root, unmount } = setup(client);
    await settle();

    expect(root.querySelector('.cloudless-notice[role="alert"]')?.textContent).toContain("newer version");
    expect(button(root, "Clear")).toBeDefined();
    expect(button(root, "Choose folder…")!.hidden).toBe(true);
    expect(root.querySelector('input[name="path"]')).not.toBeNull();
    await unmount();
  });
});
