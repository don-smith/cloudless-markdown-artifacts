// @vitest-environment happy-dom
import {
  createFakePackageClient,
  createPackageRequestError,
  createTestMountContext,
} from "@cloudless/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import type { PackageValue } from "@cloudless/package-ui-sdk";
import { describe, expect, it, vi } from "vitest";

import type { PackageContract, UiState } from "./contract.generated";
import { mount } from "./index";

const ROOT_GET = "markdown-artifacts.root.get";
const ROOT_SET = "markdown-artifacts.root.set";
const SNAPSHOT = "markdown-artifacts.tree.snapshot";
const DOCUMENT_READ = "markdown-artifacts.document.read";
const UI_STATE_GET = "markdown-artifacts.ui_state.get";
const UI_STATE_PUT = "markdown-artifacts.ui_state.put";
const ROOT = { rootId: "0123456789abcdef0123456789abcdef", path: "/home/someone/notes" };
const ENTRIES = [
  { depth: 0, name: "guides", kind: "folder" },
  { depth: 1, name: "a2.md", kind: "markdown" },
  { depth: 1, name: "a10.md", kind: "markdown" },
  { depth: 0, name: "README.md", kind: "markdown" },
];
const FILES: Record<string, string> = {
  "guides/a2.md": "# Two\n\nSee [ten](a10.md#usage).\n\n## Notes\n\nNoted.\n",
  "guides/a10.md": "# Ten\n\n## Usage\n\nUse it.\n",
  "README.md": "# Readme\n",
};

type Requests = PackageContract["requests"];
type RootGetHandler = (payload: PackageValue, signal?: AbortSignal) =>
  Requests[typeof ROOT_GET]["response"] | Promise<Requests[typeof ROOT_GET]["response"]>;

function fakeClient(overrides: {
  rootGet?: RootGetHandler;
  snapshot?: () => PackageValue;
  remembered?: UiState | null;
  saved?: UiState[];
} = {}) {
  return createFakePackageClient({
    contract: uiContract,
    requests: {
      [ROOT_GET]: overrides.rootGet ?? (() => ({ root: null, pickerAvailable: false })),
      [ROOT_SET]: (payload: PackageValue) => ({
        root: { rootId: ROOT.rootId, path: (payload as { path: string }).path },
      }),
      [SNAPSHOT]: overrides.snapshot
        ?? (() => ({ revision: 1, entries: ENTRIES, nextCursor: null, truncated: false, diagnostics: [] })),
      [DOCUMENT_READ]: (payload: PackageValue) => {
        const text = FILES[(payload as { path: string }).path] ?? "";
        return { text, size: new TextEncoder().encode(text).length, mtime: 1, nextOffset: null };
      },
      [UI_STATE_GET]: () => ({ state: overrides.remembered ?? null }),
      [UI_STATE_PUT]: (payload: PackageValue) => {
        overrides.saved?.push((payload as Requests[typeof UI_STATE_PUT]["request"]).state);
        return {};
      },
    },
  });
}

function setup(
  client: ReturnType<typeof fakeClient>,
  options: Pick<Parameters<typeof createTestMountContext>[0], "view" | "navigation"> = {},
) {
  const root = document.createElement("div").attachShadow({ mode: "open" });
  const sheetsBefore = root.adoptedStyleSheets.length;
  const unmount = mount(createTestMountContext({
    root,
    client: client.client,
    displayName: "Markdown Artifacts",
    ...options,
  }));
  const panel = () => root.querySelector<HTMLElement>('.cloudless-panel-side[data-panel-id="files"]')!;
  const main = () => root.querySelector<HTMLElement>(".cloudless-panels__main")!;
  const rows = () => [...panel().querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const row = (name: string) => rows().find((candidate) => candidate.getAttribute("aria-label") === name);
  const action = (name: string) =>
    [...panel().querySelectorAll<HTMLButtonElement>(".cloudless-panel-side__actions button")]
      .find((candidate) => candidate.textContent === name)!;
  return { root, unmount, panel, main, rows, row, action, sheetsBefore };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

describe("main view", () => {
  it("mounts synchronously with a Files panel and prompts for a folder when none is mapped", async () => {
    const client = fakeClient();
    const { root, unmount, panel, main, action, sheetsBefore } = setup(client);

    expect(main().textContent).toContain("Loading…");
    expect(panel().querySelector("h2")?.textContent).toBe("Files");
    expect(root.querySelector('[role="separator"]')?.getAttribute("aria-label")).toBe("Resize Files");
    // The SDK kit and this Package's own sheet.
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore + 2);
    await settle();

    expect(client.calls.map(({ operation }) => operation).sort()).toEqual([ROOT_GET, UI_STATE_GET].sort());
    expect(main().querySelector("h1")?.textContent).toBe("Choose a folder to read");
    expect(main().querySelector('input[name="path"]')).not.toBeNull();
    // This build has no chooser, so only the typed path is offered.
    const choose = [...main().querySelectorAll("button")].find((b) => b.textContent === "Choose folder…");
    expect(choose?.hidden).toBe(true);
    expect(main().textContent).not.toContain("Loading…");
    expect(main().querySelector('[role="alert"]:not([hidden])')).toBeNull();
    expect(panel().textContent).toContain("No folder mapped.");
    expect(panel().querySelector<HTMLElement>(".tree-view")!.hidden).toBe(true);
    expect(action("Expand all").disabled).toBe(true);
    expect(action("Collapse all").disabled).toBe(true);

    await unmount();
  });

  it("lists the folder once a typed path is mapped from the first-run prompt", async () => {
    const client = fakeClient();
    const { root, unmount, rows } = setup(client);
    await settle();

    root.querySelector<HTMLInputElement>('input[name="path"]')!.value = "/home/someone/typed";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();

    expect(client.calls.find(({ operation }) => operation === ROOT_SET)?.payload).toEqual({ path: "/home/someone/typed" });
    expect(client.calls.at(-1)?.operation).toBe(SNAPSHOT);
    expect(root.querySelector('input[name="path"]')).toBeNull();
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual(["guides", "a2.md", "a10.md", "README.md"]);

    await unmount();
  });

  it("lists the mapped folder, opens a file, and expands and collapses every folder", async () => {
    const client = fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: true }) });
    const { unmount, main, row, action } = setup(client);
    await settle();

    expect(main().querySelector("h1")?.textContent).toBe("notes");
    expect(main().textContent).toContain("Select a file to read it.");

    row("a10.md")!.click();
    expect(main().querySelector("h1")?.textContent).toBe("a10.md");
    expect(main().querySelector(".document-path")?.textContent).toBe("guides/a10.md");
    expect(row("a10.md")!.getAttribute("aria-selected")).toBe("true");
    await settle();
    expect(client.calls.find(({ operation }) => operation === DOCUMENT_READ)?.payload).toEqual({ path: "guides/a10.md", offset: 0 });
    expect(main().querySelector("article h1")?.textContent).toBe("Ten");

    expect(action("Collapse all").disabled).toBe(false);
    action("Collapse all").click();
    expect(row("a10.md")).toBeUndefined();
    expect(row("guides")!.getAttribute("aria-expanded")).toBe("false");
    action("Expand all").click();
    expect(row("a10.md")).toBeDefined();

    await unmount();
  });

  it("follows a relative link to another file, selecting it in the tree", async () => {
    const client = fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: false }) });
    const { root, unmount, main, row } = setup(client);
    document.body.append(root.host);
    await settle();
    row("a2.md")!.click();
    await settle();

    const link = [...main().querySelectorAll("a")].find((anchor) => anchor.textContent === "ten")!;
    expect(link.dataset.path).toBe("guides/a10.md");
    link.click();
    await settle();

    expect(row("a10.md")!.getAttribute("aria-selected")).toBe("true");
    expect(main().querySelector("article h1")?.textContent).toBe("Ten");
    expect(root.activeElement?.id).toBe("usage");
    await unmount();
    root.host.remove();
  });

  it("remembers collapsed headings and open front matter across a remount, through ui_state", async () => {
    let stored: UiState | null = null;
    const statefulClient = () => {
      const client = fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: false }) });
      return createFakePackageClient({
        contract: uiContract,
        requests: {
          ...Object.fromEntries([ROOT_GET, SNAPSHOT, DOCUMENT_READ].map((operation) => [
            operation,
            (payload: PackageValue, signal?: AbortSignal) => client.client.request(operation, payload, signal ? { signal } : undefined),
          ])),
          [UI_STATE_GET]: () => ({ state: stored }),
          [UI_STATE_PUT]: (payload: PackageValue) => {
            stored = (payload as Requests[typeof UI_STATE_PUT]["request"]).state;
            return {};
          },
        },
      });
    };

    const first = setup(statefulClient());
    await settle();
    first.row("a2.md")!.click();
    await settle();
    first.main().querySelector<HTMLElement>("#notes")!.click();
    expect(first.main().querySelector("#notes")!.parentElement!.dataset.collapsed).toBe("true");
    await first.unmount();
    expect(stored).toEqual({ collapsedHeadings: { "guides/a2.md": ["notes"] } });

    const second = setup(statefulClient());
    await settle();
    second.row("a2.md")!.click();
    await settle();
    expect(second.main().querySelector("#notes")!.parentElement!.dataset.collapsed).toBe("true");
    expect(second.main().querySelector("#two")!.parentElement!.dataset.collapsed).toBe("false");
    await second.unmount();
  });

  it("shows listing diagnostics and an empty folder", async () => {
    const client = fakeClient({
      rootGet: () => ({ root: ROOT, pickerAvailable: false }),
      snapshot: () => ({
        revision: 1,
        entries: [],
        nextCursor: null,
        truncated: true,
        diagnostics: [{ code: "markdown-artifacts.entry_limit", message: "Only the first 50000 entries are listed." }],
      }),
    });
    const { unmount, panel } = setup(client);
    await settle();

    expect(panel().textContent).toContain("This folder has no files to read.");
    expect(panel().querySelector(".files-diagnostics")?.textContent).toBe("Only the first 50000 entries are listed.");
    await unmount();
  });

  it("explains a mapped folder that is missing now", async () => {
    const client = fakeClient({
      rootGet: () => ({ root: ROOT, pickerAvailable: false }),
      snapshot: () => {
        throw createPackageRequestError({
          packageError: { code: "markdown-artifacts.root_unavailable", retryable: true },
        });
      },
    });
    const { unmount, main } = setup(client);
    await settle();

    expect(main().querySelector('[role="alert"]')?.textContent).toContain("missing or cannot be read");
    await unmount();
  });

  it("offers Settings only when the Shell can open them", async () => {
    const openSettings = vi.fn();
    const withNavigation = setup(fakeClient(), { navigation: { openSettings } });
    await settle();
    const button = [...withNavigation.main().querySelectorAll<HTMLButtonElement>("button")]
      .find((candidate) => candidate.textContent === "Open Settings")!;
    button.click();
    expect(openSettings).toHaveBeenCalledTimes(1);
    await withNavigation.unmount();

    const without = setup(fakeClient());
    await settle();
    const names = [...without.main().querySelectorAll("button")].map((candidate) => candidate.textContent);
    expect(names).not.toContain("Open Settings");
    await without.unmount();
  });

  it("shows the Package error code when the root cannot be read", async () => {
    const client = fakeClient({
      rootGet: () => {
        throw createPackageRequestError({
          packageError: { code: "markdown-artifacts.storage_failed", retryable: true },
        });
      },
    });
    const { unmount, main } = setup(client);
    await settle();

    expect(main().querySelector('[role="alert"]')?.textContent).toBe("markdown-artifacts.storage_failed");
    expect(main().querySelector("h1")).toBeNull();

    await unmount();
  });

  it("restores the remembered panel layout", async () => {
    const client = fakeClient({ remembered: { layout: { files: { width: 300, collapsed: true } } } });
    const { unmount, panel } = setup(client);
    expect(panel().dataset.collapsed).toBe("false");
    await settle();

    expect(panel().dataset.collapsed).toBe("true");
    expect(panel().style.getPropertyValue("--cloudless-panel-width")).toBe("300px");

    await unmount();
  });

  it("remembers a changed layout through the Backend before the mount goes away", async () => {
    const saved: UiState[] = [];
    const client = fakeClient({ saved });
    const { unmount, panel } = setup(client);
    await settle();

    panel().querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    await unmount();

    expect(saved).toEqual([{ layout: { files: { width: 280, collapsed: true } } }]);
  });

  it("aborts the pending request and removes content and styles on unmount, idempotently", async () => {
    let observed: AbortSignal | undefined;
    const client = fakeClient({
      rootGet: (_payload, signal) => {
        observed = signal;
        return new Promise<never>(() => undefined);
      },
    });
    const { root, unmount, sheetsBefore } = setup(client);
    await settle();
    await unmount();
    await unmount();

    expect(observed?.aborted).toBe(true);
    expect(root.childElementCount).toBe(0);
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore);
  });
});
