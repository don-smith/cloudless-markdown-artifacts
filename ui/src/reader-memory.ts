import { rememberedStateBytes } from "@cloudless/package-ui-sdk";

import type { UiState } from "./contract.generated";

/** The most documents whose collapsed headings are remembered (`collapsedHeadings.maxProperties`). */
export const MAX_REMEMBERED_DOCUMENTS = 50;
/** The most collapsed headings remembered for one document (`collapsedHeadings` items). */
export const MAX_COLLAPSED_PER_DOCUMENT = 256;
/** The longest heading id remembered (`headingId.maxLength`). */
export const MAX_HEADING_ID_LENGTH = 256;
/** The longest document path remembered (`collapsedHeadings` property names). */
const MAX_PATH_LENGTH = 4096;

/**
 * What the reader remembers for this activation: which headings are collapsed in each recently
 * read document, and whether front matter is shown open.
 *
 * It is mount state first. `onChange` hands each change to the caller, which saves the whole UI
 * state through `ui_state.put`, so it survives a Package switch but not a restart. Documents are
 * kept in order of their last change, and only the most recent 50 are kept.
 */
export class ReaderMemory {
  private readonly documents = new Map<string, readonly string[]>();
  private open = false;
  private changed = false;

  constructor(private readonly onChange: () => void = () => undefined) {}

  /** The collapsed heading ids of `path`. */
  collapsed(path: string): ReadonlySet<string> {
    return new Set(this.documents.get(path) ?? []);
  }

  /** Replaces the collapsed heading ids of `path`. */
  setCollapsed(path: string, ids: Iterable<string>): void {
    if (path.length === 0 || path.length > MAX_PATH_LENGTH || path.startsWith("/")) return;
    const kept = [...new Set(ids)]
      .filter((id) => id.length > 0 && id.length <= MAX_HEADING_ID_LENGTH)
      .slice(0, MAX_COLLAPSED_PER_DOCUMENT);
    const before = this.documents.get(path);
    if (before !== undefined && before.length === kept.length && before.every((id, index) => id === kept[index])) return;
    this.documents.delete(path);
    if (kept.length > 0) this.documents.set(path, kept);
    while (this.documents.size > MAX_REMEMBERED_DOCUMENTS) this.documents.delete(this.documents.keys().next().value!);
    this.changed = true;
    this.onChange();
  }

  frontMatterOpen(): boolean {
    return this.open;
  }

  setFrontMatterOpen(open: boolean): void {
    if (open === this.open) return;
    this.open = open;
    this.changed = true;
    this.onChange();
  }

  /**
   * Starts from a remembered state, unless the person has changed something in this mount
   * already: what they did since mounting wins over what arrived late.
   */
  restore(state: UiState | null): void {
    if (this.changed || state === null) return;
    this.documents.clear();
    for (const [path, ids] of Object.entries(state.collapsedHeadings ?? {})) {
      if (ids.length > 0) this.documents.set(path, ids.slice(0, MAX_COLLAPSED_PER_DOCUMENT));
    }
    while (this.documents.size > MAX_REMEMBERED_DOCUMENTS) this.documents.delete(this.documents.keys().next().value!);
    this.open = state.frontMatterOpen ?? false;
  }

  /**
   * The whole UI state: `layout` and the reader's part, within `maxBytes` of compact JSON. The
   * least recently changed documents are left out first.
   */
  state(layout: UiState["layout"], maxBytes: number): UiState {
    const entries = [...this.documents];
    const rest: UiState = layout === undefined ? {} : { layout };
    const compose = (from: number): UiState => {
      const kept = entries.slice(from);
      // Closed front matter is the default, so it is left out.
      const open = this.open ? { frontMatterOpen: true } : {};
      return kept.length === 0 ? { ...rest, ...open } : { ...rest, ...open, collapsedHeadings: Object.fromEntries(kept) };
    };
    let from = 0;
    let state = compose(from);
    while (from < entries.length && rememberedStateBytes(state) > maxBytes) state = compose(++from);
    return state;
  }
}
