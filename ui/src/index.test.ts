// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"navigation":{"disableChildFrameNavigation":true}}}
import {
  createFakePackageClient,
  createPackageRequestError,
  createTestMountContext,
} from "@cloudless/package-ui-sdk/testing";
import uiContract from "../../ui-contract.json";
import {
  INLINE_COPY_LINK_CLASS,
  type CurrentResource,
  type LinkTarget,
  type PackageLinks,
  type PackageValue,
} from "@cloudless/package-ui-sdk";
import { describe, expect, it, vi } from "vitest";

import type { PackageContract, UiState } from "./contract.generated";
import { mount } from "./index";
import { STORY_MESSAGE } from "./reader/story-navigation";

const ROOT_GET = "markdown-artifacts.root.get";
const ROOT_SET = "markdown-artifacts.root.set";
const SNAPSHOT = "markdown-artifacts.tree.snapshot";
const DOCUMENT_READ = "markdown-artifacts.document.read";
const UI_STATE_GET = "markdown-artifacts.ui_state.get";
const UI_STATE_PUT = "markdown-artifacts.ui_state.put";
const CHANGED = "markdown-artifacts.changed";
const STORY_OPEN = "markdown-artifacts.story.open";
const STORY_CLOSE = "markdown-artifacts.story.close";
const ROOT = { rootId: "0123456789abcdef0123456789abcdef", path: "/home/someone/notes" };
const ENTRIES = [
  { depth: 0, name: "guides", kind: "folder" },
  { depth: 1, name: "a2.md", kind: "markdown" },
  { depth: 1, name: "a10.md", kind: "markdown" },
  { depth: 0, name: "README.md", kind: "markdown" },
];
const FILES: Record<string, string> = {
  "guides/a2.md": "# Two\n\nSee [ten](a10.md#usage) and [below](#notes).\n\n## Notes\n\nNoted.\n",
  "guides/a10.md": "# Ten\n\n## Usage\n\nUse it.\n",
  "README.md": "# Readme\n",
};

type Requests = PackageContract["requests"];
type RootGetHandler = (payload: PackageValue, signal?: AbortSignal) =>
  Requests[typeof ROOT_GET]["response"] | Promise<Requests[typeof ROOT_GET]["response"]>;

function fakeClient(overrides: {
  rootGet?: RootGetHandler;
  snapshot?: () => PackageValue;
  /** The id a folder mapped from the prompt gets. */
  mappedId?: string;
  remembered?: UiState | null;
  saved?: UiState[];
  /** Holds the remembered state between mounts, as the Backend's memory does. */
  memory?: { state: UiState | null };
  /** Delays the answer to `ui_state.get`. */
  loading?: () => Promise<void>;
  read?: (path: string, signal?: AbortSignal) => Promise<void> | void;
  files?: Record<string, string>;
  /** Offer the `changed` subscription. */
  changes?: boolean;
} = {}) {
  const files = overrides.files ?? FILES;
  let opened = 0;
  return createFakePackageClient({
    contract: uiContract,
    requests: {
      [ROOT_GET]: overrides.rootGet ?? (() => ({ root: null, pickerAvailable: false })),
      [ROOT_SET]: (payload: PackageValue) => ({
        root: { rootId: overrides.mappedId ?? ROOT.rootId, path: (payload as { path: string }).path },
      }),
      [SNAPSHOT]: overrides.snapshot
        ?? (() => ({ revision: 1, entries: ENTRIES, nextCursor: null, truncated: false, diagnostics: [] })),
      [DOCUMENT_READ]: async (payload: PackageValue, signal?: AbortSignal) => {
        const path = (payload as { path: string }).path;
        await overrides.read?.(path, signal);
        const text = files[path] ?? "";
        return { text, size: new TextEncoder().encode(text).length, mtime: 1, nextOffset: null };
      },
      [STORY_OPEN]: (payload: PackageValue) => {
        const path = (payload as { path: string }).path;
        opened += 1;
        const view = opened.toString(16).padStart(32, "0");
        return { view, url: `cloudless-content://localhost/${view}/${path.slice(path.lastIndexOf("/") + 1)}` };
      },
      [STORY_CLOSE]: () => ({}),
      [UI_STATE_GET]: async () => {
        await overrides.loading?.();
        return { state: overrides.memory?.state ?? overrides.remembered ?? null };
      },
      [UI_STATE_PUT]: (payload: PackageValue) => {
        const { state } = payload as Requests[typeof UI_STATE_PUT]["request"];
        overrides.saved?.push(state);
        if (overrides.memory !== undefined) overrides.memory.state = state;
        return {};
      },
    },
    ...(overrides.changes === true ? { subscriptions: { [CHANGED]: () => undefined } } : {}),
  });
}

function setup(
  client: ReturnType<typeof fakeClient>,
  options: Pick<Parameters<typeof createTestMountContext>[0], "view" | "navigation" | "links"> = {},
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
      .find((candidate) => candidate.getAttribute("aria-label") === name)!;
  return { root, unmount, panel, main, rows, row, action, sheetsBefore };
}

/** The Files panel's collapsed strip. */
function filesStrip(root: ShadowRoot): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>('.cloudless-panel-side[data-panel-id="files"] .cloudless-panel-strip')!;
}

/**
 * The adopted rules that would hide `element` or one of its ancestors: `display: none`, or no
 * width or height. happy-dom does no layout, so this reads the selectors the mount adopted.
 */
function hiddenBy(root: ShadowRoot, element: Element): string[] {
  const found: string[] = [];
  const visit = (rules: CSSRuleList): void => {
    for (const rule of rules) {
      if ("cssRules" in rule && !(rule instanceof CSSStyleRule)) {
        visit((rule as CSSGroupingRule).cssRules);
        continue;
      }
      if (!(rule instanceof CSSStyleRule)) continue;
      const style = rule.style;
      const hides = style.getPropertyValue("display") === "none"
        || ["width", "height", "max-width", "max-height"].some((name) => /^0(px|rem|em|%)?$/.test(style.getPropertyValue(name).trim()));
      if (!hides) continue;
      for (let node: Element | null = element; node !== null; node = node.parentElement) {
        let matches = false;
        try {
          matches = node.matches(rule.selectorText);
        } catch {
          // A selector happy-dom cannot parse is not one of this Package's hiding rules.
        }
        if (matches) found.push(rule.selectorText);
      }
    }
  };
  for (const sheet of root.adoptedStyleSheets) visit(sheet.cssRules);
  return found;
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
    const { root, unmount, rows, row } = setup(client);
    await settle();

    root.querySelector<HTMLInputElement>('input[name="path"]')!.value = "/home/someone/typed";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();

    expect(client.calls.find(({ operation }) => operation === ROOT_SET)?.payload).toEqual({ path: "/home/someone/typed" });
    expect(client.calls.at(-1)?.operation).toBe(SNAPSHOT);
    expect(root.querySelector('input[name="path"]')).toBeNull();
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual(["guides", "README.md"]);
    row("guides")!.click();
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual(["guides", "a2.md", "a10.md", "README.md"]);

    await unmount();
  });

  it("lists the mapped folder, opens a file, and expands and collapses every folder", async () => {
    const client = fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: true }) });
    const { unmount, main, panel, row, action } = setup(client);
    await settle();

    expect(main().querySelector("h1")?.textContent).toBe("notes");
    expect(main().textContent).toContain("Select a file to read it.");

    row("guides")!.click();
    row("a10.md")!.click();
    expect(main().querySelector("h1")?.textContent).toBe("a10.md");
    expect(main().querySelector(".document-path")?.textContent).toBe("guides/a10.md");
    expect(row("a10.md")!.getAttribute("aria-selected")).toBe("true");
    await settle();
    expect(client.calls.find(({ operation }) => operation === DOCUMENT_READ)?.payload).toEqual({ path: "guides/a10.md", offset: 0 });
    expect(main().querySelector("article h1")?.textContent).toBe("Ten");

    // Icon-only controls, the same ones the reader toolbar uses, in the same order.
    const actions = [...panel().querySelectorAll<HTMLButtonElement>(".cloudless-panel-side__actions button")];
    expect(actions.map((button) => button.getAttribute("aria-label"))).toEqual(["Expand all", "Collapse all"]);
    for (const button of actions) {
      expect(button.className).toBe("icon-action");
      expect(button.title).toBe(button.getAttribute("aria-label"));
      expect(button.textContent).toBe("");
      expect(button.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    }
    expect(action("Expand all").querySelector("svg")?.dataset.icon).toBe("expand-all");
    expect(action("Collapse all").querySelector("svg")?.dataset.icon).toBe("collapse-all");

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
    row("guides")!.click();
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
    first.row("guides")!.click();
    first.row("a2.md")!.click();
    await settle();
    first.main().querySelector<HTMLElement>("#notes")!.click();
    expect(first.main().querySelector("#notes")!.parentElement!.dataset.collapsed).toBe("true");
    await first.unmount();
    expect(stored).toEqual({
      collapsedHeadings: { "guides/a2.md": ["notes"] },
      folderTree: { rootId: ROOT.rootId, expandedByDefault: false, exceptions: ["guides"] },
    });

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

  it("collapses the Files panel to a strip named Files that expands it again", async () => {
    const client = fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: false }) });
    const { root, unmount, panel, row } = setup(client);
    await settle();

    panel().querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
    expect(panel().dataset.collapsed).toBe("true");
    const strip = filesStrip(root);
    expect(strip.hidden).toBe(false);
    expect(strip.getAttribute("aria-label")).toBe("Expand Files");
    expect(strip.textContent).toBe("Files");
    expect(hiddenBy(root, strip)).toEqual([]);

    strip.click();
    expect(panel().dataset.collapsed).toBe("false");
    expect(strip.hidden).toBe(true);
    expect(panel().querySelector<HTMLElement>(".cloudless-panel-side__body")!.hidden).toBe(false);
    expect(panel().querySelector<HTMLElement>(".tree-view")!.hidden).toBe(false);
    expect(row("README.md")).toBeDefined();

    await unmount();
  });

  it("shows the Files strip after a remount with a remembered collapsed layout", async () => {
    const client = fakeClient({ remembered: { layout: { files: { width: 300, collapsed: true } } } });
    const { root, unmount, panel } = setup(client);
    await settle();

    expect(panel().dataset.collapsed).toBe("true");
    const strip = filesStrip(root);
    expect(strip.hidden).toBe(false);
    expect(hiddenBy(root, strip)).toEqual([]);
    strip.click();
    expect(panel().dataset.collapsed).toBe("false");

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

describe("remembering the Files tree", () => {
  const NESTED = [
    { depth: 0, name: "guides", kind: "folder" },
    { depth: 1, name: "advanced", kind: "folder" },
    { depth: 2, name: "deep.md", kind: "markdown" },
    { depth: 0, name: "reference", kind: "folder" },
    { depth: 1, name: "api.md", kind: "markdown" },
    { depth: 0, name: "README.md", kind: "markdown" },
  ];
  const listing = (entries: readonly PackageValue[]) => () => ({
    revision: 1, entries: [...entries], nextCursor: null, truncated: false, diagnostics: [],
  });
  const mapped = (rootId = ROOT.rootId) => ({
    rootGet: () => ({ root: { ...ROOT, rootId }, pickerAvailable: false }),
    snapshot: listing(NESTED),
  });
  const labels = (view: ReturnType<typeof setup>) => view.rows().map((row) => row.getAttribute("aria-label"));
  const collapsePanel = (view: ReturnType<typeof setup>) =>
    view.panel().querySelector<HTMLButtonElement>(".cloudless-panel-chevron")!.click();
  /** A `ui_state.get` that answers only once released. */
  function gate() {
    let release!: () => void;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release, loading: () => opened };
  }

  it.each([
    ["Collapse all", ["guides", "advanced", "reference", "README.md"]],
    ["Expand all", ["guides", "reference", "api.md", "README.md"]],
  ])("shows the same folders after a remount, from %s", async (choice, shown) => {
    const memory = { state: null as UiState | null };
    const first = setup(fakeClient({ ...mapped(), memory }));
    await settle();
    expect(labels(first)).toEqual(["guides", "reference", "README.md"]);
    first.action(choice).click();
    first.row("guides")!.click();
    expect(labels(first)).toEqual(shown);
    await first.unmount();

    const second = setup(fakeClient({ ...mapped(), memory }));
    await settle();
    expect(labels(second)).toEqual(shown);
    // Back to a fresh tree: there is nothing left to remember.
    second.action("Collapse all").click();
    await second.unmount();
    expect(memory.state).toEqual({});
  });

  it("does not remember folders toggled while filtering", async () => {
    const memory = { state: null as UiState | null };
    const { unmount, panel, row, action } = setup(fakeClient({ ...mapped(), memory }));
    await settle();
    const filter = panel().querySelector<HTMLInputElement>('input[type="search"]')!;
    filter.value = "deep";
    filter.dispatchEvent(new Event("input"));
    row("guides")!.click();
    action("Collapse all").click();
    action("Expand all").click();
    await unmount();
    expect(memory.state).toBeNull();
  });

  it("starts collapsed when a different folder is mapped between mounts", async () => {
    const memory: { state: UiState | null } = {
      state: { folderTree: { rootId: "another", expandedByDefault: true, exceptions: ["reference"] } },
    };
    const view = setup(fakeClient({ ...mapped(), memory }));
    await settle();
    expect(labels(view)).toEqual(["guides", "reference", "README.md"]);
    view.row("reference")!.click();
    await view.unmount();
    expect(memory.state).toEqual({ folderTree: { rootId: ROOT.rootId, expandedByDefault: false, exceptions: ["reference"] } });
  });

  it("starts collapsed when a different folder is mapped in the same mount", async () => {
    const memory = { state: null as UiState | null };
    let forgotten = false;
    const client = fakeClient({
      memory,
      mappedId: "another",
      changes: true,
      rootGet: () => ({ root: forgotten ? null : ROOT, pickerAvailable: false }),
      snapshot: () => {
        if (forgotten) throw createPackageRequestError({ packageError: { code: "markdown-artifacts.root_not_set", retryable: false } });
        return listing(NESTED)();
      },
    });
    const view = setup(client);
    await settle();
    view.action("Expand all").click();
    expect(view.row("deep.md")).toBeDefined();

    forgotten = true;
    await client.emit(CHANGED, { revision: 2, changedPaths: [], truncated: false });
    await settle();
    expect(view.main().querySelector("h1")?.textContent).toBe("Choose a folder to read");
    forgotten = false;
    view.root.querySelector<HTMLInputElement>('input[name="path"]')!.value = "/home/someone/other";
    view.root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(labels(view)).toEqual(["guides", "reference", "README.md"]);

    view.row("guides")!.click();
    await view.unmount();
    expect(memory.state).toEqual({ folderTree: { rootId: "another", expandedByDefault: false, exceptions: ["guides"] } });
  });

  it("draws the first tree, and opens a waiting link, only once the remembered state has loaded", async () => {
    const { release, loading } = gate();
    const target: LinkTarget = { segments: ["files", "README.md"] };
    const shell = fakeLinks(target);
    const client = fakeClient({
      ...mapped(),
      loading,
      remembered: { folderTree: { rootId: ROOT.rootId, expandedByDefault: true, exceptions: [] } },
    });
    const view = setup(client, { links: shell.links });
    const { done } = shell.navigate(target);
    await settle();
    expect(client.calls.some(({ operation }) => operation === SNAPSHOT)).toBe(true);
    expect(labels(view)).toEqual([]);
    expect(shell.commits()).toEqual([]);

    release();
    await done;
    expect(labels(view)).toEqual(["guides", "advanced", "deep.md", "reference", "api.md", "README.md"]);
    expect(shell.commits()).toEqual([{ target, label: "README.md" }]);
    await view.unmount();
  });

  it("holds a change made before the remembered state has loaded, then saves it with the rest", async () => {
    vi.useFakeTimers();
    try {
      const { release, loading } = gate();
      const before: UiState = {
        layout: { files: { width: 300, collapsed: false } },
        collapsedHeadings: { "README.md": ["readme"] },
        frontMatterOpen: true,
        folderTree: { rootId: ROOT.rootId, expandedByDefault: false, exceptions: ["guides"] },
      };
      const memory: { state: UiState | null } = { state: before };
      const saved: UiState[] = [];
      const view = setup(fakeClient({ ...mapped(), memory, saved, loading }));
      collapsePanel(view);
      await settle();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(saved).toEqual([]);

      release();
      await settle();
      expect(view.panel().dataset.collapsed).toBe("true");
      await vi.advanceTimersByTimeAsync(5_000);
      // The person's layout wins; everything else is what was remembered.
      expect(saved).toEqual([{ ...before, layout: { files: { width: 280, collapsed: true } } }]);
      await view.unmount();
      expect(saved).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves nothing after loading when nothing changed", async () => {
    const saved: UiState[] = [];
    const { unmount } = setup(fakeClient({
      ...mapped(),
      saved,
      remembered: { folderTree: { rootId: ROOT.rootId, expandedByDefault: true, exceptions: ["guides"] } },
    }));
    await settle();
    await unmount();
    expect(saved).toEqual([]);
  });

  it("leaves what was remembered alone when it closes before loading finishes", async () => {
    const { release, loading } = gate();
    const saved: UiState[] = [];
    const view = setup(fakeClient({ ...mapped(), saved, loading }));
    collapsePanel(view);
    await settle();
    await view.unmount();
    release();
    await settle();
    expect(saved).toEqual([]);
    expect(view.root.childElementCount).toBe(0);
  });

  it("keeps the remembered folders when something else is saved before the mapped folder is known", async () => {
    const folderTree = { rootId: ROOT.rootId, expandedByDefault: false, exceptions: ["guides"] };
    const memory: { state: UiState | null } = { state: { folderTree } };
    const view = setup(fakeClient({ memory, rootGet: () => new Promise<never>(() => undefined) }));
    await settle();
    collapsePanel(view);
    await view.unmount();
    expect(memory.state).toEqual({ layout: { files: { width: 280, collapsed: true } }, folderTree });
  });

  it("remembers layout, headings and front matter in full beside a tree that does not fit", async () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    // The reader's part and the tree's part, each filled to its last byte.
    const collapsedHeadings: Record<string, string[]> = { "README.md": ["readme"] };
    const layout = { files: { width: 300, collapsed: true } };
    const reader = { layout, frontMatterOpen: true, collapsedHeadings };
    for (let index = 0; bytes(reader) < 16_384 - 300; index += 1) collapsedHeadings[`doc-${index}.md`] = Array.from({ length: 40 }, (_, id) => `heading-${id}`);
    collapsedHeadings["pad.md"] = ["p"];
    collapsedHeadings["pad.md"] = ["p".repeat(1 + 16_384 - bytes(reader))];
    expect(bytes(reader)).toBe(16_384);
    const names = Array.from({ length: 380 }, (_, index) => `folder-${String(index).padStart(3, "0")}-${"x".repeat(70)}`);
    const folderTree = { rootId: ROOT.rootId, expandedByDefault: false, exceptions: names };
    names[0] += "x".repeat(32_768 - bytes(folderTree));
    expect(bytes(folderTree)).toBe(32_768);

    const client = (memory: { state: UiState | null }) => fakeClient({
      rootGet: () => ({ root: ROOT, pickerAvailable: false }),
      files: { "README.md": "---\ntitle: Readme\n---\n# Readme\n\nText.\n" },
      memory,
      snapshot: listing([
        { depth: 0, name: "README.md", kind: "markdown" },
        ...["new-1", "new-2", ...names].flatMap((name) => [
          { depth: 0, name, kind: "folder" },
          { depth: 1, name: `in-${name}.md`, kind: "markdown" },
        ]),
      ]),
    });
    const memory: { state: UiState | null } = {
      state: { ...reader, layout: { files: { width: 300, collapsed: false } }, folderTree },
    };

    // Both parts at their limits still fit together.
    const first = setup(client(memory));
    await settle();
    collapsePanel(first);
    await first.unmount();
    expect(memory.state).toEqual({ ...reader, folderTree });

    // More headings than fit: only the headings give way.
    const crowded = { state: { ...memory.state, collapsedHeadings: { "old.md": ["x".repeat(200)], ...collapsedHeadings } } as UiState | null };
    const crowdedView = setup(client(crowded));
    await settle();
    crowdedView.root.querySelector<HTMLButtonElement>(".cloudless-panel-strip")!.click();
    collapsePanel(crowdedView);
    await crowdedView.unmount();
    expect(crowded.state).toEqual({ ...reader, folderTree });

    // More folders than fit: only the tree gives way, oldest change first.
    const second = setup(client(memory));
    await settle();
    second.row("new-1")!.click();
    second.row("new-2")!.click();
    expect(second.row(names[0]!)!.getAttribute("aria-expanded")).toBe("true");
    await second.unmount();
    const { folderTree: tree, ...rest } = memory.state!;
    expect(rest).toEqual(reader);
    expect(bytes(tree)).toBeLessThanOrEqual(32_768);
    expect(tree!.exceptions).toEqual([...names.slice(1), "new-1", "new-2"]);

    const third = setup(client(memory));
    await settle();
    expect(third.panel().dataset.collapsed).toBe("true");
    expect(third.panel().style.getPropertyValue("--cloudless-panel-width")).toBe("300px");
    expect(third.row("new-1")!.getAttribute("aria-expanded")).toBe("true");
    expect(third.row(names[0]!)!.getAttribute("aria-expanded")).toBe("false");
    expect(third.row(names[1]!)!.getAttribute("aria-expanded")).toBe("true");
    third.row("README.md")!.click();
    await settle();
    expect(third.main().querySelector("#readme")!.parentElement!.dataset.collapsed).toBe("true");
    expect(third.main().querySelector("details")!.open).toBe(true);
    await third.unmount();
  });
});

/** A stand-in for the Shell's linking interface, recording what the UI asks of it. */
function fakeLinks(initialTarget: LinkTarget | null = null) {
  let handler: ((target: LinkTarget, signal: AbortSignal) => void | Promise<void>) | undefined;
  const reports: (CurrentResource | null)[] = [];
  const follows: string[] = [];
  const copies: CurrentResource[] = [];
  const links: PackageLinks = {
    initialTarget,
    onNavigate(registered) {
      handler = registered;
      return () => {
        if (handler === registered) handler = undefined;
      };
    },
    setCurrentResource(resource) {
      reports.push(resource);
    },
    follow(href) {
      follows.push(href);
    },
    async copyLink(resource) {
      copies.push(resource);
      return { ok: true };
    },
  };
  /** Delivers a target as the runtime does, with its own abort controller. */
  const navigate = (target: LinkTarget) => {
    const controller = new AbortController();
    if (handler === undefined) throw new Error("no navigation handler registered");
    const done = Promise.resolve(handler(target, controller.signal));
    return { controller, done };
  };
  /** The committed resources reported, without the clears between them. */
  const commits = () => reports.filter((report): report is CurrentResource => report !== null);
  return { links, reports, commits, follows, copies, navigate, registered: () => handler !== undefined };
}

const HREF = "cloudless://team.cloudless.test.team";
const file = (path: string, fragment?: string): LinkTarget =>
  fragment === undefined ? { segments: ["files", ...path.split("/")] } : { segments: ["files", ...path.split("/")], fragment };

describe("addresses and links", () => {
  const mapped = () => ({ rootGet: () => ({ root: ROOT, pickerAvailable: false }) });

  it("opens the initial target at its heading, over a remembered collapse, and reports it", async () => {
    const target = file("guides/a10.md", "usage");
    const shell = fakeLinks(target);
    const client = fakeClient({ ...mapped(), remembered: { collapsedHeadings: { "guides/a10.md": ["ten", "usage"] } } });
    const { root, unmount, main, row } = setup(client, { links: shell.links });
    document.body.append(root.host);
    expect(shell.registered()).toBe(true);
    // The runtime delivers the cold target once mount has returned.
    const { done } = shell.navigate(target);
    await done;

    expect(main().querySelector(".reader-title")?.textContent).toBe("a10.md");
    expect(main().textContent).not.toContain("Select a file to read it.");
    expect(root.activeElement?.id).toBe("usage");
    expect(main().querySelector("#ten")!.parentElement!.dataset.collapsed).toBe("false");
    expect(main().querySelector("#usage")!.parentElement!.dataset.collapsed).toBe("false");
    expect(shell.commits()).toEqual([{ target, label: "a10.md" }]);
    expect(row("a10.md")!.getAttribute("aria-selected")).toBe("true");

    await unmount();
    expect(shell.registered()).toBe(false);
    root.host.remove();
  });

  it("aborts a navigation that is still reading when another arrives, and reports only the latest", async () => {
    const signals = new Map<string, AbortSignal>();
    const client = fakeClient({
      ...mapped(),
      read: (path, signal) => {
        if (signal !== undefined) signals.set(path, signal);
        if (path !== "guides/a2.md") return;
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      },
    });
    const shell = fakeLinks();
    const { unmount, main } = setup(client, { links: shell.links });
    await settle();

    const first = shell.navigate(file("guides/a2.md"));
    await settle();
    expect(signals.get("guides/a2.md")?.aborted).toBe(false);
    // The runtime aborts older work when it delivers a newer target.
    first.controller.abort();
    const second = shell.navigate(file("guides/a10.md"));
    await Promise.all([first.done, second.done]);

    expect(signals.get("guides/a2.md")?.aborted).toBe(true);
    expect(main().querySelector(".reader-title")?.textContent).toBe("a10.md");
    expect(main().querySelector("article h1")?.textContent).toBe("Ten");
    expect(shell.commits()).toEqual([{ target: file("guides/a10.md"), label: "a10.md" }]);
    await unmount();
  });

  it("reports each committed document and heading, but not tree movement or collapsing", async () => {
    const shell = fakeLinks();
    const { root, unmount, main, row, panel } = setup(fakeClient(mapped()), { links: shell.links });
    document.body.append(root.host);
    await settle();
    expect(shell.commits()).toEqual([]);

    row("guides")!.click();
    row("a2.md")!.click();
    await settle();
    expect(shell.commits()).toEqual([{ target: file("guides/a2.md"), label: "a2.md" }]);

    // Moving the tree cursor and collapsing a section are not history steps.
    row("a2.md")!.focus();
    panel().querySelector(".tree-view .tree")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    main().querySelector<HTMLElement>("#notes")!.click();
    await settle();
    expect(shell.commits()).toHaveLength(1);

    // Back and Forward deliver targets: another document, then a heading of it.
    await shell.navigate(file("guides/a10.md")).done;
    await shell.navigate(file("guides/a10.md", "usage")).done;
    expect(root.activeElement?.id).toBe("usage");
    await shell.navigate(file("guides/a2.md", "notes")).done;
    expect(main().querySelector("#notes")!.parentElement!.dataset.collapsed).toBe("false");
    expect(shell.commits()).toEqual([
      { target: file("guides/a2.md"), label: "a2.md" },
      { target: file("guides/a10.md"), label: "a10.md" },
      { target: file("guides/a10.md", "usage"), label: "a10.md" },
      { target: file("guides/a2.md", "notes"), label: "a2.md" },
    ]);
    // A heading the document does not have is not claimed.
    await shell.navigate(file("guides/a2.md", "nowhere")).done;
    expect(shell.commits().at(-1)).toEqual({ target: file("guides/a2.md"), label: "a2.md" });

    await unmount();
    root.host.remove();
  });

  it.each([
    ["an unlisted file", file("guides/gone.md")],
    ["another prefix", { segments: ["documents", "abc"] }],
    ["a dot segment", { segments: ["files", "..", "a.md"] }],
  ])("shows %s as not found and clears the current resource", async (_name, target) => {
    const shell = fakeLinks();
    const { unmount, main, row } = setup(fakeClient(mapped()), { links: shell.links });
    await settle();
    row("guides")!.click();
    row("a2.md")!.click();
    await settle();

    await shell.navigate(target).done;
    expect(main().querySelector('[role="alert"]')?.textContent).toContain("not in the mapped folder");
    expect(row("a2.md")!.getAttribute("aria-selected")).toBe("false");
    expect(shell.reports.at(-1)).toBeNull();
    await unmount();
  });

  it("follows relative document and fragment links through the Shell", async () => {
    const shell = fakeLinks();
    const client = fakeClient(mapped());
    const { unmount, main, row } = setup(client, { links: shell.links });
    await settle();
    row("guides")!.click();
    row("a2.md")!.click();
    await settle();

    const link = (text: string) => [...main().querySelectorAll("a")].find((anchor) => anchor.textContent === text)!;
    link("ten").click();
    link("below").click();
    await settle();

    expect(shell.follows).toEqual([`${HREF}/files/guides/a10.md#usage`, `${HREF}/files/guides/a2.md#notes`]);
    // Following is the Shell's job: the reader stays where it is until a target arrives.
    expect(main().querySelector(".reader-title")?.textContent).toBe("a2.md");
    expect(client.calls.filter(({ operation }) => operation === DOCUMENT_READ)).toHaveLength(1);
    await unmount();
  });

  it("copies a heading link through the Shell", async () => {
    const shell = fakeLinks();
    const { unmount, main, row } = setup(fakeClient(mapped()), { links: shell.links });
    await settle();
    row("guides")!.click();
    row("a10.md")!.click();
    await settle();

    main().querySelector<HTMLButtonElement>(`#usage .${INLINE_COPY_LINK_CLASS}`)!.click();
    await settle();
    expect(shell.copies).toEqual([{ target: file("guides/a10.md", "usage"), label: "a10.md — Usage" }]);
    expect(main().querySelector("#usage")!.parentElement!.dataset.collapsed).toBe("false");
    await unmount();
  });

  it("navigates internally and offers no copy links when mounted without links", async () => {
    const { unmount, main, row } = setup(fakeClient(mapped()));
    await settle();
    row("guides")!.click();
    row("a2.md")!.click();
    await settle();
    expect(main().querySelector(`.${INLINE_COPY_LINK_CLASS}`)).toBeNull();

    [...main().querySelectorAll("a")].find((anchor) => anchor.textContent === "below")!.click();
    expect(main().querySelector("#notes")!.parentElement!.dataset.collapsed).toBe("false");
    await unmount();
  });
});

describe("revealing the open document", () => {
  const NESTED = [
    { depth: 0, name: "guides", kind: "folder" },
    { depth: 1, name: "advanced", kind: "folder" },
    { depth: 2, name: "deep.md", kind: "markdown" },
    { depth: 2, name: "story.html", kind: "html" },
    { depth: 0, name: "reference", kind: "folder" },
    { depth: 1, name: "api.md", kind: "markdown" },
    { depth: 0, name: "README.md", kind: "markdown" },
  ];
  const COLLAPSED = ["guides", "reference", "README.md"];
  const REVEALED = ["guides", "advanced", "deep.md", "story.html", "reference", "README.md"];
  const nested = (overrides: Parameters<typeof fakeClient>[0] = {}) => {
    let revision = 1;
    let entries: readonly PackageValue[] = NESTED;
    const client = fakeClient({
      rootGet: () => ({ root: ROOT, pickerAvailable: false }),
      snapshot: () => ({ revision, entries: [...entries], nextCursor: null, truncated: false, diagnostics: [] }),
      files: { "README.md": "# Readme\n\n[Deep](guides/advanced/deep.md)\n", "guides/advanced/deep.md": "# Deep\n" },
      changes: true,
      ...overrides,
    });
    const refresh = async (added: PackageValue) => {
      revision += 1;
      entries = [...entries, added];
      await client.emit(CHANGED, { revision, changedPaths: [], truncated: true });
      await settle();
    };
    return { client, refresh };
  };
  const labels = (view: ReturnType<typeof setup>) => view.rows().map((row) => row.getAttribute("aria-label"));
  const cursor = (view: ReturnType<typeof setup>) =>
    view.rows().filter((row) => row.tabIndex === 0).map((row) => row.getAttribute("aria-label"));
  const filter = (view: ReturnType<typeof setup>, text: string) => {
    const input = view.panel().querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = text;
    input.dispatchEvent(new Event("input"));
  };

  it.each(["deep.md", "story.html"])("shows %s, opened from the filter, once the filter is cleared", async (name) => {
    const memory = { state: null as UiState | null };
    const view = setup(nested({ memory }).client);
    await settle();
    filter(view, name);
    view.row(name)!.click();
    await settle();
    expect(labels(view)).toEqual(["guides", "advanced", name]);

    filter(view, "");
    expect(labels(view)).toEqual(REVEALED);
    expect(cursor(view)).toEqual([name]);
    expect(view.row(name)!.getAttribute("aria-selected")).toBe("true");
    // Saved like any other change to the tree.
    await view.unmount();
    expect(memory.state?.folderTree).toEqual({
      rootId: ROOT.rootId, expandedByDefault: false, exceptions: ["guides", "guides/advanced"],
    });
  });

  it("puts the cursor back when nothing was opened while filtering", async () => {
    const view = setup(nested().client);
    await settle();
    view.row("README.md")!.click();
    await settle();
    filter(view, "deep");
    filter(view, "");
    expect(labels(view)).toEqual(COLLAPSED);
    expect(cursor(view)).toEqual(["README.md"]);
    await view.unmount();
  });

  it("reveals the target of a relative link", async () => {
    const view = setup(nested().client);
    await settle();
    view.row("README.md")!.click();
    await settle();
    [...view.main().querySelectorAll("a")].find((anchor) => anchor.textContent === "Deep")!.click();
    await settle();
    expect(labels(view)).toEqual(REVEALED);
    expect(cursor(view)).toEqual(["deep.md"]);
    await view.unmount();
  });

  it("reveals the target of a Shell link, but nothing for one that is not listed", async () => {
    const shell = fakeLinks();
    const view = setup(nested().client, { links: shell.links });
    await settle();
    await shell.navigate(file("guides/advanced/gone.md")).done;
    expect(labels(view)).toEqual(COLLAPSED);
    await shell.navigate(file("guides/advanced/deep.md")).done;
    expect(labels(view)).toEqual(REVEALED);
    await view.unmount();
  });

  it.each([
    ["a collapsed", { expandedByDefault: false, exceptions: ["reference"] },
      ["guides", "advanced", "deep.md", "story.html", "reference", "api.md", "README.md"]],
    ["an expanded", { expandedByDefault: true, exceptions: ["guides", "reference"] }, REVEALED],
  ])("keeps the remembered folders of %s tree when a Shell link opens the Package", async (_name, tree, shown) => {
    const target = file("guides/advanced/deep.md");
    const shell = fakeLinks(target);
    const memory: { state: UiState | null } = { state: { folderTree: { rootId: ROOT.rootId, ...tree } } };
    const view = setup(nested({ memory }).client, { links: shell.links });
    await shell.navigate(target).done;
    expect(labels(view)).toEqual(shown);
    await view.unmount();

    // A plain return to the Package shows the same folders.
    const again = setup(nested({ memory }).client);
    await settle();
    expect(labels(again)).toEqual(shown);
    await again.unmount();
  });

  it("leaves the open document's folder closed by hand, through a refresh and a plain return", async () => {
    const memory = { state: null as UiState | null };
    const { client, refresh } = nested({ memory });
    const shell = fakeLinks();
    const view = setup(client, { links: shell.links });
    await settle();
    await shell.navigate(file("guides/advanced/deep.md")).done;
    view.row("guides")!.click();
    expect(labels(view)).toEqual(COLLAPSED);

    const reads = () => client.calls.filter(({ operation }) => operation === DOCUMENT_READ).length;
    const before = reads();
    await refresh({ depth: 0, name: "TODO.md", kind: "markdown" });
    // The tree was listed again and the open document read again.
    expect(reads()).toBe(before + 1);
    expect(labels(view)).toEqual([...COLLAPSED, "TODO.md"]);
    await view.unmount();

    const again = setup(nested({ memory }).client);
    await settle();
    expect(labels(again)).toEqual(COLLAPSED);
    await again.unmount();
  });
});

describe("live refresh", () => {
  const listingOf = (revision: number, entries: readonly PackageValue[]) => () => ({
    revision,
    entries: [...entries],
    nextCursor: null,
    truncated: false,
    diagnostics: [],
  });

  function live(files: Record<string, string> = { ...FILES }) {
    let snapshot = listingOf(1, ENTRIES);
    const client = fakeClient({
      rootGet: () => ({ root: ROOT, pickerAvailable: false }),
      snapshot: () => snapshot(),
      files,
      changes: true,
    });
    return {
      client,
      files,
      list(revision: number, entries: readonly PackageValue[]) {
        snapshot = listingOf(revision, entries);
      },
      count: (operation: string) => client.calls.filter((call) => call.operation === operation).length,
    };
  }

  it("listens for changes before it lists, and stops on unmount", async () => {
    const { client } = live();
    const { unmount } = setup(client);
    await settle();
    const operations = client.calls.map(({ operation }) => operation);
    expect(operations.indexOf(CHANGED)).toBeGreaterThan(-1);
    expect(operations.indexOf(CHANGED)).toBeLessThan(operations.indexOf(SNAPSHOT));
    await unmount();
    // A change after unmount goes nowhere.
    await client.emit(CHANGED, { revision: 2, changedPaths: [], truncated: false });
  });

  it("lists the tree again in place, keeping expansion, cursor and filter", async () => {
    const fake = live();
    const { root, unmount, panel, rows, row, action } = setup(fake.client);
    document.body.append(root.host);
    await settle();

    // Collapse "guides" in an expanded tree, and put the cursor on README.md.
    action("Expand all").click();
    row("guides")!.click();
    expect(row("a2.md")).toBeUndefined();
    row("README.md")!.focus();
    row("README.md")!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    const cursor = () => rows().find((candidate) => candidate.tabIndex === 0)?.getAttribute("aria-label");
    expect(cursor()).toBe("README.md");

    fake.list(2, [...ENTRIES, { depth: 0, name: "TODO.md", kind: "markdown" }]);
    await fake.client.emit(CHANGED, { revision: 2, changedPaths: ["TODO.md"], truncated: false });
    await settle();

    expect(rows().map((candidate) => candidate.getAttribute("aria-label"))).toEqual(["guides", "README.md", "TODO.md"]);
    expect(row("guides")!.getAttribute("aria-expanded")).toBe("false");
    expect(cursor()).toBe("README.md");
    expect(root.activeElement?.getAttribute("aria-label")).toBe("README.md");
    expect(fake.count(DOCUMENT_READ)).toBe(0);

    // A filter stays applied over the new listing.
    const filter = panel().querySelector<HTMLInputElement>('input[type="search"]')!;
    filter.value = "a1";
    filter.dispatchEvent(new Event("input"));
    expect(rows().map((candidate) => candidate.getAttribute("aria-label"))).toEqual(["guides", "a10.md"]);
    fake.list(3, [
      { depth: 0, name: "guides", kind: "folder" },
      { depth: 1, name: "a2.md", kind: "markdown" },
      { depth: 1, name: "a10.md", kind: "markdown" },
      { depth: 1, name: "a11.md", kind: "markdown" },
      { depth: 0, name: "README.md", kind: "markdown" },
    ]);
    await fake.client.emit(CHANGED, { revision: 3, changedPaths: ["guides/a11.md", "TODO.md"], truncated: false });
    await settle();
    expect(filter.value).toBe("a1");
    expect(rows().map((candidate) => candidate.getAttribute("aria-label"))).toEqual(["guides", "a10.md", "a11.md"]);

    // A change that leaves the revision alone does not list again.
    const listed = fake.count(SNAPSHOT);
    await fake.client.emit(CHANGED, { revision: 3, changedPaths: ["README.md"], truncated: false });
    await settle();
    expect(fake.count(SNAPSHOT)).toBe(listed);

    await unmount();
    root.host.remove();
  });

  it.each([
    ["Collapse all", "Expand all", "false", ["added", "guides", "README.md"]],
    ["Expand all", "Collapse all", "true", ["added", "new.md", "guides", "a2.md", "a10.md", "README.md"]],
  ])("after %s, a folder that appears later follows it", async (choice, opposite, expanded, shown) => {
    const fake = live();
    const { unmount, rows, row, action } = setup(fake.client);
    await settle();
    // The last choice for all folders decides, not the state the tree starts in.
    action(opposite).click();
    action(choice).click();

    fake.list(2, [
      { depth: 0, name: "added", kind: "folder" },
      { depth: 1, name: "new.md", kind: "markdown" },
      ...ENTRIES,
    ]);
    await fake.client.emit(CHANGED, { revision: 2, changedPaths: ["added/new.md"], truncated: false });
    await settle();

    expect(row("added")!.getAttribute("aria-expanded")).toBe(expanded);
    expect(rows().map((candidate) => candidate.getAttribute("aria-label"))).toEqual(shown);
    await unmount();
  });

  it("reads the open document again in place, keeping scroll and collapsed sections, without navigating", async () => {
    const fake = live();
    const shell = fakeLinks();
    const { unmount, main, row } = setup(fake.client, { links: shell.links });
    await settle();
    row("guides")!.click();
    row("a2.md")!.click();
    await settle();
    expect(main().querySelector("article h1")?.textContent).toBe("Two");
    const reported = shell.reports.length;
    // Collapse "Notes".
    const notes = main().querySelector("#notes")!.closest<HTMLElement>("[data-section]")!;
    notes.querySelector<HTMLButtonElement>("[data-section-toggle]")!.click();
    expect(notes.dataset.collapsed).toBe("true");
    const scroller = () => main().querySelector<HTMLElement>(".reader-scroll")!;
    scroller().scrollTop = 40;

    // A change elsewhere leaves it alone.
    await fake.client.emit(CHANGED, { revision: 1, changedPaths: ["README.md"], truncated: false });
    await settle();
    expect(fake.count(DOCUMENT_READ)).toBe(1);

    fake.files["guides/a2.md"] = "# Two, edited\n\n## Notes\n\nNoted again.\n";
    await fake.client.emit(CHANGED, { revision: 1, changedPaths: ["guides/a2.md"], truncated: false });
    await settle();
    expect(fake.count(DOCUMENT_READ)).toBe(2);
    expect(fake.count(SNAPSHOT)).toBe(1);
    expect(main().querySelector("article h1")?.textContent).toBe("Two, edited");
    expect(main().querySelector("#notes")!.closest<HTMLElement>("[data-section]")!.dataset.collapsed).toBe("true");
    expect(scroller().scrollTop).toBe(40);
    expect(row("a2.md")!.getAttribute("aria-selected")).toBe("true");
    // Not a navigation: the Shell hears nothing new.
    expect(shell.reports).toHaveLength(reported);

    // A truncated change reads everything again.
    fake.files["guides/a2.md"] = "# Two, again\n";
    await fake.client.emit(CHANGED, { revision: 1, changedPaths: [], truncated: true });
    await settle();
    expect(fake.count(SNAPSHOT)).toBe(2);
    expect(main().querySelector("article h1")?.textContent).toBe("Two, again");

    await unmount();
  });

  it("says so when the open document was removed", async () => {
    const fake = live();
    const shell = fakeLinks();
    const { unmount, main, row } = setup(fake.client, { links: shell.links });
    await settle();
    row("guides")!.click();
    row("a2.md")!.click();
    await settle();

    fake.list(2, ENTRIES.filter((entry) => entry.name !== "a2.md"));
    await fake.client.emit(CHANGED, { revision: 2, changedPaths: ["guides/a2.md"], truncated: false });
    await settle();

    expect(main().querySelector('[role="status"]')?.textContent).toBe("This file was removed.");
    expect(main().querySelector(".document-path")?.textContent).toBe("guides/a2.md");
    expect(main().querySelector("article")).toBeNull();
    expect(row("a2.md")).toBeUndefined();
    expect(fake.count(DOCUMENT_READ)).toBe(1);
    expect(shell.reports.at(-1)).toBeNull();

    await unmount();
  });
});

describe("HTML stories", () => {
  const STORY_ENTRIES = [...ENTRIES, { depth: 0, name: "Story.html", kind: "html" }];
  const listing = (revision = 1, entries: readonly PackageValue[] = STORY_ENTRIES) =>
    ({ revision, entries, nextCursor: null, truncated: false, diagnostics: [] }) as PackageValue;
  const storyClient = (overrides: Parameters<typeof fakeClient>[0] = {}) =>
    fakeClient({ rootGet: () => ({ root: ROOT, pickerAvailable: false }), snapshot: () => listing(), ...overrides });
  const view = (index: number) => index.toString(16).padStart(32, "0");
  const payloads = (client: ReturnType<typeof fakeClient>, operation: string) =>
    client.calls.filter((call) => call.operation === operation).map((call) => call.payload);

  function frames(main: () => HTMLElement) {
    const frame = () => main().querySelector("iframe");
    const send = (data: unknown, source: MessageEventSource | null = frame()?.contentWindow ?? null) =>
      window.dispatchEvent(new MessageEvent("message", { data, source }));
    return { frame, send };
  }

  it("opens an HTML story in a sandboxed content view and reports it", async () => {
    const shell = fakeLinks();
    const client = storyClient();
    const { unmount, main, row } = setup(client, { links: shell.links });
    await settle();

    row("Story.html")!.click();
    await settle();

    expect(payloads(client, STORY_OPEN)).toEqual([{ path: "Story.html" }]);
    const { frame } = frames(main);
    expect(frame()?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame()?.src).toBe(`cloudless-content://localhost/${view(1)}/Story.html`);
    expect(main().querySelector(".reader-title")?.textContent).toBe("Story.html");
    expect(row("Story.html")!.getAttribute("aria-selected")).toBe("true");
    expect(client.calls.filter(({ operation }) => operation === DOCUMENT_READ)).toHaveLength(0);
    expect(shell.commits().at(-1)?.target).toEqual(file("Story.html"));
    await unmount();
  });

  it("follows a story's relative links through the Shell, and ignores other messages", async () => {
    const shell = fakeLinks();
    const { root, unmount, main, row } = setup(storyClient(), { links: shell.links });
    // A frame has a window only in a document.
    document.body.append(root.host);
    await settle();
    row("Story.html")!.click();
    await settle();
    const { send } = frames(main);

    send({ type: STORY_MESSAGE.navigation, href: "guides/a10.md#usage" }, {} as Window);
    send({ type: STORY_MESSAGE.navigation, href: "guides/a10.md", path: "guides/a10.md" });
    send({ type: STORY_MESSAGE.navigation, href: "../outside.md" });
    expect(shell.follows).toEqual([]);

    send({ type: STORY_MESSAGE.navigation, href: "guides/a10.md#usage" });
    expect(shell.follows).toEqual([`${HREF}/files/guides/a10.md#usage`]);
    await unmount();
    root.host.remove();
  });

  it("without links, opens a story's link here and closes the story's view", async () => {
    const client = storyClient();
    const { root, unmount, main, row } = setup(client);
    document.body.append(root.host);
    await settle();
    row("guides")!.click();
    row("Story.html")!.click();
    await settle();

    frames(main).send({ type: STORY_MESSAGE.navigation, href: "guides/a10.md" });
    await settle();

    expect(main().querySelector("article h1")?.textContent).toBe("Ten");
    expect(row("a10.md")!.getAttribute("aria-selected")).toBe("true");
    expect(main().querySelector("iframe")).toBeNull();
    expect(payloads(client, STORY_CLOSE)).toEqual([{ view: view(1) }]);
    await unmount();
    root.host.remove();
  });

  it("closes the story's view when another file is selected, and on unmount", async () => {
    const client = storyClient();
    const { unmount, main, row } = setup(client);
    await settle();
    row("Story.html")!.click();
    await settle();
    row("README.md")!.click();
    await settle();
    expect(payloads(client, STORY_CLOSE)).toEqual([{ view: view(1) }]);
    expect(main().querySelector("article h1")?.textContent).toBe("Readme");

    row("Story.html")!.click();
    await settle();
    expect(main().querySelector("iframe")).not.toBeNull();
    await unmount();
    expect(payloads(client, STORY_CLOSE)).toEqual([{ view: view(1) }, { view: view(2) }]);
  });

  it("opens the story again in place when it changes, without navigating", async () => {
    const shell = fakeLinks();
    let snapshot = listing();
    const client = storyClient({ snapshot: () => snapshot, changes: true });
    const { unmount, main, row } = setup(client, { links: shell.links });
    await settle();
    row("Story.html")!.click();
    await settle();
    const reported = shell.reports.length;

    await client.emit(CHANGED, { revision: 1, changedPaths: ["Story.html"], truncated: false });
    await settle();

    expect(payloads(client, STORY_OPEN)).toEqual([{ path: "Story.html" }, { path: "Story.html" }]);
    expect(main().querySelector("iframe")?.src).toBe(`cloudless-content://localhost/${view(2)}/Story.html`);
    expect(payloads(client, STORY_CLOSE)).toEqual([{ view: view(1) }]);
    expect(shell.reports).toHaveLength(reported);

    snapshot = listing(2, ENTRIES);
    await client.emit(CHANGED, { revision: 2, changedPaths: ["Story.html"], truncated: false });
    await settle();
    expect(main().querySelector('[role="status"]')?.textContent).toBe("This file was removed.");
    expect(main().querySelector("iframe")).toBeNull();
    expect(payloads(client, STORY_CLOSE)).toEqual([{ view: view(1) }, { view: view(2) }]);
    await unmount();
  });
});
