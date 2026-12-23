// @vitest-environment happy-dom
/**
 * Real-root qualification, UI side. Run on demand by `scripts/measure-root.mjs`, never by
 * `npm test` (Vitest's default include does not match `*.measure.ts`).
 *
 * It replays what `backend/tests/measure_root.rs` recorded in `MEASURE_OUT`: every
 * `tree.snapshot` page and the large Markdown files. It mounts the real UI over the SDK's fake
 * Package client, times the first tree and Expand all, and times the reader on each large file
 * with the real renderer, sanitizer and Shiki.
 *
 * happy-dom has no layout or paint, so these are approximations of the Shell's webview; the
 * manual check in the Shell is the final evidence.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { PackageValue } from "@cloudless/package-ui-sdk";
import { createFakePackageClient, createTestMountContext } from "@cloudless/package-ui-sdk/testing";
import { expect, it } from "vitest";

import uiContract from "../../ui-contract.json";
import { mount } from "../src/index";
import { ReaderMemory } from "../src/reader-memory";
import { createReaderView } from "../src/reader-view";
import { createReaderSource } from "../src/source";

type Page = { revision: number; entries: unknown[]; nextCursor: string | null };
type LargeDocument = { path: string; size: number; file: string };

const out = process.env.MEASURE_OUT;
if (out === undefined) throw new Error("set MEASURE_OUT to the Backend measurement's folder");
const pages = JSON.parse(readFileSync(join(out, "snapshot.json"), "utf8")) as Page[];
const backend = JSON.parse(readFileSync(join(out, "backend.json"), "utf8")) as { documents: LargeDocument[] };
const report: Record<string, unknown> = {};

const round = (ms: number) => Math.round(ms * 10) / 10;

async function until(condition: () => boolean, limitMs = 120_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

it("shows the first tree and expands it", async () => {
  const byCursor = new Map<string | undefined, Page>();
  pages.forEach((page, index) => byCursor.set(index === 0 ? undefined : (pages[index - 1]!.nextCursor ?? ""), page));
  const client = createFakePackageClient({
    contract: uiContract,
    requests: {
      "markdown-artifacts.root.get": () => ({
        root: { rootId: "0123456789abcdef0123456789abcdef", path: "/measured" },
        pickerAvailable: false,
      }),
      "markdown-artifacts.tree.snapshot": (payload: PackageValue) =>
        byCursor.get((payload as { cursor?: string }).cursor) as unknown as PackageValue,
      "markdown-artifacts.ui_state.get": () => ({ state: null }),
      "markdown-artifacts.ui_state.put": () => ({}),
    },
    subscriptions: { "markdown-artifacts.changed": () => undefined },
  });
  const root = document.createElement("div").attachShadow({ mode: "open" });
  document.body.append(root.host);
  const entries = pages.reduce((sum, page) => sum + page.entries.length, 0);
  const rows = () => root.querySelectorAll('[role="treeitem"]').length;
  const action = (name: string) =>
    [...root.querySelectorAll<HTMLButtonElement>(".cloudless-panel-side__actions button")]
      .find((candidate) => candidate.textContent === name)!;

  // The listing alone: every page through the fake client (which checks each reply against the
  // contract, as the Host does) and the tree built from the entries.
  const listing = performance.now();
  const listed = await createReaderSource(client.client).tree();
  const listingMs = performance.now() - listing;
  expect(listed.truncated).toBe(false);

  const started = performance.now();
  const unmount = mount(createTestMountContext({ root, client: client.client, displayName: "Markdown Artifacts" }));
  await until(() => rows() > 0);
  const firstTreeMs = performance.now() - started;
  const drawnRows = rows();
  expect(drawnRows).toBeGreaterThan(0);

  const collapse = performance.now();
  action("Collapse all").click();
  const collapseAllMs = performance.now() - collapse;
  const collapsedRows = rows();
  const expand = performance.now();
  action("Expand all").click();
  const expandAllMs = performance.now() - expand;
  expect(rows()).toBeGreaterThan(0);

  report.tree = {
    entries,
    pages: pages.length,
    listingMs: round(listingMs),
    firstTreeMs: round(firstTreeMs),
    drawnRows,
    collapseAllMs: round(collapseAllMs),
    collapsedRows,
    expandAllMs: round(expandAllMs),
  };
  await unmount();
  root.host.remove();
}, 600_000);

it("renders each large document", async () => {
  const documents = [];
  for (const large of backend.documents) {
    const text = readFileSync(join(out, large.file), "utf8");
    const view = createReaderView({
      source: {
        read: async (path) => ({ path, text, size: large.size, mtime: 1 }),
        asset: async () => {
          throw new Error("no images in the measurement");
        },
      },
      memory: new ReaderMemory(),
      lookup: () => undefined,
      onOpenLink: () => undefined,
    });
    document.body.append(view.element);
    const started = performance.now();
    const outcome = await view.open(large.path, "markdown");
    const shownMs = performance.now() - started;
    await view.settled();
    const settledMs = performance.now() - started;
    expect(outcome).toBe("shown");
    documents.push({
      path: large.path,
      size: large.size,
      shownMs: round(shownMs),
      settledMs: round(settledMs),
      highlighted: view.element.querySelectorAll("pre.shiki").length,
      sections: view.element.querySelectorAll("[data-section]").length,
    });
    view.dispose();
  }
  report.documents = documents;
  writeFileSync(join(out, "ui.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}, 600_000);
