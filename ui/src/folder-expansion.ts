import { rememberedStateBytes } from "@cloudless/package-ui-sdk";

import type { FolderTree } from "./contract.generated";

/** The most exceptions saved (`folderTree.exceptions.maxItems`). */
export const MAX_FOLDER_EXCEPTIONS = 512;
/** The longest folder path saved (`relativePath.maxLength`). */
const MAX_PATH_LENGTH = 4096;

/** Whether the contract accepts `path`. One it refuses would lose the whole save. */
const savable = (path: string): boolean => path.length > 0 && path.length <= MAX_PATH_LENGTH && !path.startsWith("/");

/**
 * Which folders of the Files tree are expanded: a default for every folder, and the folders that
 * differ from it.
 *
 * Every folder starts collapsed. Expand all and Collapse all set the default and clear the
 * exceptions, so a folder that appears later follows the last such choice. Opening a file reveals
 * it: the folders that contain it are expanded.
 *
 * It belongs to one mapped folder, by `rootId`. `onChange` hands each change a person makes to the
 * caller, which saves `state` with the rest of the UI state, so the tree survives a Package switch
 * but not a restart.
 */
export class FolderExpansion {
  private rootId: string | undefined;
  private expandedByDefault = false;
  /** Paths of the folders that differ from the default, the least recently changed first. */
  private readonly exceptions = new Set<string>();

  constructor(private readonly onChange: () => void = () => undefined) {}

  isExpanded(path: string): boolean {
    return this.exceptions.has(path) !== this.expandedByDefault;
  }

  /** Expands the folder if it is collapsed, and collapses it if it is expanded. */
  toggle(path: string): void {
    if (!this.exceptions.delete(path)) this.exceptions.add(path);
    this.onChange();
  }

  /** Expands every folder that contains the file `path`, as one change, or none if they all are. */
  reveal(path: string): void {
    let changed = false;
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      const folder = path.slice(0, end);
      if (this.isExpanded(folder)) continue;
      if (!this.exceptions.delete(folder)) this.exceptions.add(folder);
      changed = true;
    }
    if (changed) this.onChange();
  }

  expandAll(): void {
    this.setAll(true);
    this.onChange();
  }

  collapseAll(): void {
    this.setAll(false);
    this.onChange();
  }

  /**
   * Starts from a remembered tree. Call it before `open`, which drops the tree if it belongs to
   * another folder; until then `state` still returns it, so an earlier save does not lose it.
   */
  restore(tree: FolderTree | undefined): void {
    if (tree === undefined) return;
    this.rootId = tree.rootId;
    this.setAll(tree.expandedByDefault);
    for (const path of tree.exceptions) this.exceptions.add(path);
  }

  /** Shows the mapped folder `rootId`: every folder is collapsed unless the tree is already its own. */
  open(rootId: string): void {
    if (rootId === this.rootId) return;
    this.rootId = rootId;
    this.setAll(false);
  }

  /**
   * What to remember, within `maxBytes` of compact JSON and `MAX_FOLDER_EXCEPTIONS`, or undefined
   * for a tree that is all collapsed. The least recently changed exceptions are left out first;
   * the tree itself keeps them.
   */
  state(maxBytes: number): FolderTree | undefined {
    if (this.rootId === undefined) return undefined;
    const { rootId, expandedByDefault } = this;
    const kept: string[] = [];
    let bytes = rememberedStateBytes({ rootId, expandedByDefault, exceptions: [] });
    for (const path of [...this.exceptions].reverse()) {
      if (!savable(path)) continue;
      // The path as a JSON string, after a comma unless it is the only one.
      bytes += rememberedStateBytes(path) + (kept.length > 0 ? 1 : 0);
      if (kept.length === MAX_FOLDER_EXCEPTIONS || bytes > maxBytes) break;
      kept.push(path);
    }
    if (!expandedByDefault && kept.length === 0) return undefined;
    return { rootId, expandedByDefault, exceptions: kept.reverse() };
  }

  private setAll(expanded: boolean): void {
    this.expandedByDefault = expanded;
    this.exceptions.clear();
  }
}
