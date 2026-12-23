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
const UI_STATE_GET = "markdown-artifacts.ui_state.get";
const UI_STATE_PUT = "markdown-artifacts.ui_state.put";

type Requests = PackageContract["requests"];
type RootGetHandler = (payload: PackageValue, signal?: AbortSignal) =>
  Requests[typeof ROOT_GET]["response"] | Promise<Requests[typeof ROOT_GET]["response"]>;

function rootNotSet(): never {
  throw createPackageRequestError({
    packageError: { code: "markdown-artifacts.root_not_set", retryable: false },
  });
}

function fakeClient(overrides: {
  rootGet?: RootGetHandler;
  remembered?: UiState | null;
  saved?: UiState[];
} = {}) {
  return createFakePackageClient({
    contract: uiContract,
    requests: {
      [ROOT_GET]: overrides.rootGet ?? rootNotSet,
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
  return { root, unmount, panel, sheetsBefore };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("main view", () => {
  it("mounts synchronously with a Files panel and shows that no folder is mapped", async () => {
    const client = fakeClient();
    const { root, unmount, panel, sheetsBefore } = setup(client);

    const main = root.querySelector<HTMLElement>(".cloudless-panels__main")!;
    expect(main.textContent).toContain("Loading…");
    expect(panel().querySelector("h2")?.textContent).toBe("Files");
    expect(root.querySelector('[role="separator"]')?.getAttribute("aria-label")).toBe("Resize Files");
    // The SDK kit and this Package's own sheet.
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore + 2);
    await settle();

    expect(client.calls.map(({ operation }) => operation).sort()).toEqual([ROOT_GET, UI_STATE_GET].sort());
    expect(main.querySelector("h1")?.textContent).toBe("No folder mapped");
    expect(main.textContent).not.toContain("Loading…");
    expect(main.querySelector('[role="alert"]')).toBeNull();
    expect(panel().textContent).toContain("No folder mapped");

    await unmount();
  });

  it("shows the same empty state when the Backend reports no root", async () => {
    const client = fakeClient({ rootGet: () => ({ root: null, pickerAvailable: false }) });
    const { root, unmount } = setup(client);
    await settle();

    expect(root.querySelector(".cloudless-panels__main h1")?.textContent).toBe("No folder mapped");

    await unmount();
  });

  it("offers Settings only when the Shell can open them", async () => {
    const openSettings = vi.fn();
    const withNavigation = setup(fakeClient(), { navigation: { openSettings } });
    await settle();
    const button = withNavigation.root.querySelector<HTMLButtonElement>(".cloudless-panels__main button")!;
    expect(button.textContent).toBe("Open Settings");
    button.click();
    expect(openSettings).toHaveBeenCalledTimes(1);
    await withNavigation.unmount();

    const without = setup(fakeClient());
    await settle();
    expect(without.root.querySelector(".cloudless-panels__main button")).toBeNull();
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
    const { root, unmount } = setup(client);
    await settle();

    const alert = root.querySelector('.cloudless-panels__main [role="alert"]');
    expect(alert?.textContent).toBe("markdown-artifacts.storage_failed");
    expect(root.querySelector(".cloudless-panels__main h1")?.textContent).not.toBe("No folder mapped");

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

    expect(saved).toEqual([{ layout: { files: { width: 260, collapsed: true } } }]);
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

describe("settings view", () => {
  it("mounts the settings placeholder without the reader's panels or requests", async () => {
    const client = fakeClient();
    const { root, unmount, sheetsBefore } = setup(client, { view: "settings" });
    await settle();

    expect(root.querySelector("h1")?.textContent).toBe("Folder");
    expect(root.textContent).toContain("No folder mapped");
    expect(root.querySelector(".cloudless-panel-side")).toBeNull();
    expect(client.calls).toEqual([]);
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore + 2);

    await unmount();
    await unmount();
    expect(root.childElementCount).toBe(0);
    expect(root.adoptedStyleSheets).toHaveLength(sheetsBefore);
  });
});
