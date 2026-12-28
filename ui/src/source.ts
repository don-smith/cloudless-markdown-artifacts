import {
  packageErrorCode,
  typedPackageClient,
  type PackageClient,
  type PackageRequestError,
} from "@cloudless/package-ui-sdk";

import type { Diagnostic, EntryKind, PackageContract, Root, SyncStatus, TreeEntry } from "./contract.generated";

/**
 * The reader's data seam.
 *
 * Rendering and navigation depend only on `ReaderSource`, so a later synchronised source can
 * replace the local folder without changing them. `createReaderSource` implements it over the
 * Package Backend; `createFolderMapping` holds the operations that choose the folder, which only
 * the settings form uses.
 */

export const REVISION_CHANGED = "markdown-artifacts.revision_changed";
export const ROOT_NOT_SET = "markdown-artifacts.root_not_set";
export const ROOT_INVALID = "markdown-artifacts.root_invalid";
export const ROOT_UNAVAILABLE = "markdown-artifacts.root_unavailable";
export const INVALID_OFFSET = "markdown-artifacts.invalid_offset";

/** A listed file's kind. */
export type DocumentKind = Exclude<EntryKind, "folder">;

export type FolderNode = { kind: "folder"; name: string; path: string; children: TreeNode[] };
export type DocumentNode = { kind: "document"; documentKind: DocumentKind; name: string; path: string };
/** One node of the folder tree. `path` is relative to the root and `/`-separated. */
export type TreeNode = FolderNode | DocumentNode;

/** The whole listing of the mapped folder. */
export type ReaderTree = Readonly<{
  revision: number;
  nodes: TreeNode[];
  /** Whether the Backend stopped listing at its entry limit. */
  truncated: boolean;
  diagnostics: readonly Diagnostic[];
}>;

/** One text file, read whole. */
export type ReaderDocument = Readonly<{ path: string; text: string; size: number; mtime: number }>;

/** An HTML story staged and opened as a content view: `url` is what its frame shows. */
export type ReaderStory = Readonly<{ view: string; url: string }>;

/** What changed in the mapped folder. */
export type ReaderChange = PackageContract["subscriptions"]["markdown-artifacts.changed"]["event"];

export interface ReaderSource {
  /** The mapped folder, or null when none is mapped. */
  root(signal?: AbortSignal): Promise<Root | null>;
  /** The whole folder tree. */
  tree(signal?: AbortSignal): Promise<ReaderTree>;
  /** One text file, read whole. */
  read(path: string, signal?: AbortSignal): Promise<ReaderDocument>;
  /** One image as a `data:` URL. */
  asset(path: string, signal?: AbortSignal): Promise<string>;
  /** Stages the HTML story at `path` and opens a content view over it. */
  openStory(path: string, signal?: AbortSignal): Promise<ReaderStory>;
  /** Closes a content view `openStory` opened. */
  closeStory(view: string): Promise<void>;
  /** Calls `handler` for each change. Resolves with the function that stops listening. */
  onChanged(handler: (change: ReaderChange) => void): Promise<() => Promise<void>>;
}

/** The mapping and whether this build has a native folder chooser. */
export type MappingState = Readonly<{ root: Root | null; pickerAvailable: boolean; privateSync?: SyncStatus }>;

export interface FolderMapping {
  get(signal?: AbortSignal): Promise<MappingState>;
  set(path: string, signal?: AbortSignal): Promise<Root>;
  clear(signal?: AbortSignal): Promise<void>;
  /** Opens the native folder chooser. Resolves with the chosen path, or null when cancelled. */
  choose(signal?: AbortSignal): Promise<string | null>;
}

/** A listing whose depths do not describe a tree. */
export class MalformedTreeError extends Error {
  constructor(index: number) {
    super(`The folder listing is malformed at entry ${index}.`);
    this.name = "MalformedTreeError";
  }
}

/**
 * Rebuilds the tree from the Backend's flat pre-order entries: each entry's depth is its parent
 * folder's depth plus one, and its path is its ancestors' names joined with `/`.
 */
export function buildTree(entries: readonly TreeEntry[]): TreeNode[] {
  const nodes: TreeNode[] = [];
  const open: FolderNode[] = [];
  entries.forEach((entry, index) => {
    if (entry.depth > open.length) throw new MalformedTreeError(index);
    open.length = entry.depth;
    const parent = open.at(-1);
    const path = parent === undefined ? entry.name : `${parent.path}/${entry.name}`;
    const siblings = parent === undefined ? nodes : parent.children;
    if (entry.kind === "folder") {
      const folder: FolderNode = { kind: "folder", name: entry.name, path, children: [] };
      siblings.push(folder);
      open.push(folder);
    } else {
      siblings.push({ kind: "document", documentKind: entry.kind, name: entry.name, path });
    }
  });
  return nodes;
}

const options = (signal?: AbortSignal) => (signal === undefined ? undefined : { signal });

export function createReaderSource(packageClient: PackageClient): ReaderSource {
  const client = typedPackageClient<PackageContract>(packageClient);

  const collect = async (signal?: AbortSignal): Promise<ReaderTree> => {
    const first = await client.request("markdown-artifacts.tree.snapshot", {}, options(signal));
    const entries = [...first.entries];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await client.request(
        "markdown-artifacts.tree.snapshot",
        { revision: first.revision, cursor },
        options(signal),
      );
      entries.push(...page.entries);
      cursor = page.nextCursor;
    }
    return {
      revision: first.revision,
      nodes: buildTree(entries),
      truncated: first.truncated,
      diagnostics: first.diagnostics,
    };
  };

  const readOnce = async (path: string, signal?: AbortSignal): Promise<ReaderDocument | null> => {
    const first = await client.request("markdown-artifacts.document.read", { path, offset: 0 }, options(signal));
    const chunks = [first.text];
    let next = first.nextOffset;
    while (next !== null) {
      let chunk;
      try {
        chunk = await client.request("markdown-artifacts.document.read", { path, offset: next }, options(signal));
      } catch (error) {
        // The file shrank, or changed so the offset now falls inside a character.
        if (packageErrorCode(error) === INVALID_OFFSET) return null;
        throw error;
      }
      // The file changed between chunks.
      if (chunk.size !== first.size || chunk.mtime !== first.mtime) return null;
      chunks.push(chunk.text);
      next = chunk.nextOffset;
    }
    return { path, text: chunks.join(""), size: first.size, mtime: first.mtime };
  };

  return {
    async root(signal) {
      return (await client.request("markdown-artifacts.root.get", {}, options(signal))).root;
    },
    async tree(signal) {
      try {
        return await collect(signal);
      } catch (error) {
        // The listing changed while it was paged: start once more from the first page.
        if (packageErrorCode(error) !== REVISION_CHANGED) throw error;
        return await collect(signal);
      }
    },
    async read(path, signal) {
      const document = (await readOnce(path, signal)) ?? (await readOnce(path, signal));
      if (document === null) throw new Error(`${path} kept changing while it was read.`);
      return document;
    },
    async asset(path, signal) {
      return (await client.request("markdown-artifacts.asset.read", { path }, options(signal))).dataUrl;
    },
    async openStory(path, signal) {
      const { view, url } = await client.request("markdown-artifacts.story.open", { path }, options(signal));
      return { view, url };
    },
    async closeStory(view) {
      await client.request("markdown-artifacts.story.close", { view });
    },
    async onChanged(handler) {
      const subscription = await client.subscribe("markdown-artifacts.changed", {}, handler);
      return () => subscription.close();
    },
  };
}

export function createFolderMapping(packageClient: PackageClient): FolderMapping {
  const client = typedPackageClient<PackageContract>(packageClient);
  return {
    async get(signal) {
      return await client.request("markdown-artifacts.root.get", {}, options(signal));
    },
    async set(path, signal) {
      return (await client.request("markdown-artifacts.root.set", { path }, options(signal))).root;
    },
    async clear(signal) {
      await client.request("markdown-artifacts.root.clear", {}, options(signal));
    },
    choose(signal) {
      return new Promise<string | null>((resolve, reject) => {
        let settled = false;
        let close: (() => Promise<void>) | undefined;
        const finish = (outcome: () => void): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", aborted);
          outcome();
          void close?.();
        };
        const aborted = (): void =>
          finish(() => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        if (signal?.aborted === true) {
          aborted();
          return;
        }
        signal?.addEventListener("abort", aborted);
        client
          .subscribe(
            "markdown-artifacts.picker.choose",
            {},
            (event) => finish(() => resolve("path" in event ? event.path : null)),
            {
              onTerminated: (error: PackageRequestError | null) =>
                finish(() => (error === null ? resolve(null) : reject(error))),
            },
          )
          .then(
            (subscription) => {
              close = () => subscription.close();
              if (settled) void close();
            },
            (error: unknown) => finish(() => reject(error)),
          );
      });
    },
  };
}
