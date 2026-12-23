// @vitest-environment happy-dom
import { createFakePackageClient, createPackageRequestError } from "@cloudless/package-ui-sdk/testing";
import type { PackageValue } from "@cloudless/package-ui-sdk";
import uiContract from "../../ui-contract.json";
import { describe, expect, it } from "vitest";

import type { TreeEntry } from "./contract.generated";
import { buildTree, createFolderMapping, createReaderSource, MalformedTreeError } from "./source";

const SNAPSHOT = "markdown-artifacts.tree.snapshot";
const PICKER = "markdown-artifacts.picker.choose";

const entries: TreeEntry[] = [
  { depth: 0, name: "guides", kind: "folder" },
  { depth: 1, name: "deep", kind: "folder" },
  { depth: 2, name: "leaf.md", kind: "markdown" },
  { depth: 1, name: "a2.md", kind: "markdown" },
  { depth: 0, name: "images", kind: "folder" },
  { depth: 1, name: "logo.svg", kind: "image" },
  { depth: 0, name: "notes.txt", kind: "text" },
  { depth: 0, name: "story.html", kind: "html" },
];

function revisionChanged(): never {
  throw createPackageRequestError({
    packageError: { code: "markdown-artifacts.revision_changed", retryable: true },
  });
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("buildTree", () => {
  it("rebuilds nested folders and full paths from depths", () => {
    expect(buildTree(entries)).toEqual([
      {
        kind: "folder",
        name: "guides",
        path: "guides",
        children: [
          {
            kind: "folder",
            name: "deep",
            path: "guides/deep",
            children: [{ kind: "document", documentKind: "markdown", name: "leaf.md", path: "guides/deep/leaf.md" }],
          },
          { kind: "document", documentKind: "markdown", name: "a2.md", path: "guides/a2.md" },
        ],
      },
      {
        kind: "folder",
        name: "images",
        path: "images",
        children: [{ kind: "document", documentKind: "image", name: "logo.svg", path: "images/logo.svg" }],
      },
      { kind: "document", documentKind: "text", name: "notes.txt", path: "notes.txt" },
      { kind: "document", documentKind: "html", name: "story.html", path: "story.html" },
    ]);
    expect(buildTree([])).toEqual([]);
  });

  it("refuses a depth that skips a level", () => {
    expect(() => buildTree([{ depth: 1, name: "a.md", kind: "markdown" }])).toThrow(MalformedTreeError);
    expect(() =>
      buildTree([
        { depth: 0, name: "a.md", kind: "markdown" },
        { depth: 1, name: "b.md", kind: "markdown" },
      ]),
    ).toThrow(MalformedTreeError);
  });
});

describe("ReaderSource.tree", () => {
  it("collects every page of one revision", async () => {
    const payloads: PackageValue[] = [];
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        [SNAPSHOT]: (payload) => {
          payloads.push(payload);
          const cursor = (payload as { cursor?: string }).cursor;
          if (cursor === undefined) {
            return { revision: 4, entries: entries.slice(0, 3), nextCursor: "r4.o3", truncated: true, diagnostics: [{ code: "markdown-artifacts.entry_limit", message: "Only the first 50000 entries are listed." }] };
          }
          if (cursor === "r4.o3") {
            return { revision: 4, entries: entries.slice(3, 6), nextCursor: "r4.o6", truncated: true, diagnostics: [] };
          }
          return { revision: 4, entries: entries.slice(6), nextCursor: null, truncated: true, diagnostics: [] };
        },
      },
    });

    const tree = await createReaderSource(fake.client).tree();

    expect(payloads).toEqual([{}, { revision: 4, cursor: "r4.o3" }, { revision: 4, cursor: "r4.o6" }]);
    expect(tree.nodes).toEqual(buildTree(entries));
    expect(tree.revision).toBe(4);
    expect(tree.truncated).toBe(true);
    expect(tree.diagnostics).toEqual([{ code: "markdown-artifacts.entry_limit", message: "Only the first 50000 entries are listed." }]);
  });

  it("starts again once when the revision changes mid-paging", async () => {
    let revision = 1;
    let calls = 0;
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        [SNAPSHOT]: (payload) => {
          calls += 1;
          const cursor = (payload as { cursor?: string }).cursor;
          if (cursor === undefined) {
            return { revision, entries: entries.slice(0, 1), nextCursor: `r${revision}.o1`, truncated: false, diagnostics: [] };
          }
          if (cursor !== `r${revision}.o1`) revisionChanged();
          if (revision === 1) {
            revision = 2;
            revisionChanged();
          }
          return { revision, entries: [{ depth: 1, name: "a.md", kind: "markdown" }], nextCursor: null, truncated: false, diagnostics: [] };
        },
      },
    });

    const tree = await createReaderSource(fake.client).tree();

    expect(calls).toBe(4);
    expect(tree.revision).toBe(2);
    expect(tree.nodes[0]).toMatchObject({ path: "guides", children: [{ path: "guides/a.md" }] });
  });

  it("gives up after a second revision change", async () => {
    let revision = 0;
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        [SNAPSHOT]: (payload) => {
          if ((payload as { cursor?: string }).cursor === undefined) {
            revision += 1;
            return { revision, entries: entries.slice(0, 1), nextCursor: `r${revision}.o1`, truncated: false, diagnostics: [] };
          }
          revisionChanged();
        },
      },
    });

    await expect(createReaderSource(fake.client).tree()).rejects.toMatchObject({
      packageError: { code: "markdown-artifacts.revision_changed" },
    });
  });
});

describe("ReaderSource.read", () => {
  it("joins chunks of one unchanged file", async () => {
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        "markdown-artifacts.document.read": (payload) => {
          const { offset } = payload as { offset: number };
          return offset === 0
            ? { text: "# Hello ", size: 13, mtime: 7, nextOffset: 8 }
            : { text: "world", size: 13, mtime: 7, nextOffset: null };
        },
      },
    });

    await expect(createReaderSource(fake.client).read("a.md")).resolves.toEqual({
      path: "a.md",
      text: "# Hello world",
      size: 13,
      mtime: 7,
    });
  });

  it("starts again from the first chunk when the file changes between chunks", async () => {
    let reads = 0;
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        "markdown-artifacts.document.read": (payload) => {
          reads += 1;
          const { offset } = payload as { offset: number };
          // The first pass's second chunk finds the file shorter than its offset.
          if (reads === 2) {
            throw createPackageRequestError({
              packageError: { code: "markdown-artifacts.invalid_offset", retryable: false },
            });
          }
          return offset === 0
            ? { text: "new ", size: 8, mtime: 9, nextOffset: 4 }
            : { text: "text", size: 8, mtime: 9, nextOffset: null };
        },
      },
    });

    await expect(createReaderSource(fake.client).read("a.md")).resolves.toEqual({
      path: "a.md",
      text: "new text",
      size: 8,
      mtime: 9,
    });
    expect(reads).toBe(4);
  });

  it("passes on a read's Package error", async () => {
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        "markdown-artifacts.document.read": () => {
          throw createPackageRequestError({ packageError: { code: "markdown-artifacts.not_text", retryable: false } });
        },
      },
    });

    await expect(createReaderSource(fake.client).read("a.md")).rejects.toMatchObject({
      packageError: { code: "markdown-artifacts.not_text" },
    });
  });
});

describe("ReaderSource stories", () => {
  const OPEN = "markdown-artifacts.story.open";
  const CLOSE = "markdown-artifacts.story.close";
  const VIEW = "0".repeat(31) + "1";

  it("opens a story's content view with the caller's signal and closes it by id", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        [OPEN]: (_payload, signal) => {
          signals.push(signal);
          return { view: VIEW, url: `cloudless-content://localhost/${VIEW}/Story.html` };
        },
        [CLOSE]: () => ({}),
      },
    });
    const source = createReaderSource(fake.client);
    const controller = new AbortController();

    await expect(source.openStory("guides/Story.html", controller.signal)).resolves.toEqual({
      view: VIEW,
      url: `cloudless-content://localhost/${VIEW}/Story.html`,
    });
    expect(signals).toEqual([controller.signal]);
    await expect(source.closeStory(VIEW)).resolves.toBeUndefined();
    expect(fake.calls.map(({ operation, payload }) => [operation, payload])).toEqual([
      [OPEN, { path: "guides/Story.html" }],
      [CLOSE, { view: VIEW }],
    ]);
  });

  it("passes on a story's Package error", async () => {
    const fake = createFakePackageClient({
      contract: uiContract,
      requests: {
        [OPEN]: () => {
          throw createPackageRequestError({
            packageError: { code: "markdown-artifacts.story_unavailable", retryable: false, details: { reason: "too_large" } },
          });
        },
      },
    });

    await expect(createReaderSource(fake.client).openStory("Big.html")).rejects.toMatchObject({
      packageError: { code: "markdown-artifacts.story_unavailable" },
    });
  });
});

describe("FolderMapping.choose", () => {
  function picker() {
    return createFakePackageClient({ contract: uiContract, subscriptions: { [PICKER]: () => undefined } });
  }

  it("resolves with the chosen path", async () => {
    const fake = picker();
    const chosen = createFolderMapping(fake.client).choose();
    await settle();
    await fake.emit(PICKER, { path: "/home/someone/notes" });

    await expect(chosen).resolves.toBe("/home/someone/notes");
  });

  it("resolves with null when the chooser is cancelled", async () => {
    const fake = picker();
    const chosen = createFolderMapping(fake.client).choose();
    await settle();
    await fake.emit(PICKER, { cancelled: true });

    await expect(chosen).resolves.toBeNull();
  });

  it("rejects with the Package's error", async () => {
    const fake = picker();
    const chosen = createFolderMapping(fake.client).choose();
    await settle();
    const busy = createPackageRequestError({ packageError: { code: "markdown-artifacts.picker_busy", retryable: true } });
    fake.terminate(PICKER, busy);

    await expect(chosen).rejects.toBe(busy);
  });

  it("rejects as aborted when its signal aborts", async () => {
    const fake = picker();
    const controller = new AbortController();
    const chosen = createFolderMapping(fake.client).choose(controller.signal);
    await settle();
    controller.abort();

    await expect(chosen).rejects.toMatchObject({ name: "AbortError" });
  });
});
