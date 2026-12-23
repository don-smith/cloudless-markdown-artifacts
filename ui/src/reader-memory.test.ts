import { rememberedStateBytes } from "@cloudless/package-ui-sdk";
import { describe, expect, it, vi } from "vitest";

import { MAX_COLLAPSED_PER_DOCUMENT, MAX_HEADING_ID_LENGTH, MAX_REMEMBERED_DOCUMENTS, ReaderMemory } from "./reader-memory";

describe("ReaderMemory", () => {
  it("reports each change and leaves closed front matter and empty documents out of the state", () => {
    const onChange = vi.fn();
    const memory = new ReaderMemory(onChange);
    expect(memory.state(undefined, 16_384)).toEqual({});

    memory.setCollapsed("a.md", ["one", "two", "one"]);
    memory.setCollapsed("a.md", ["one", "two"]);
    memory.setFrontMatterOpen(true);
    memory.setFrontMatterOpen(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(memory.state({ files: { width: 280, collapsed: false } }, 16_384)).toEqual({
      layout: { files: { width: 280, collapsed: false } },
      collapsedHeadings: { "a.md": ["one", "two"] },
      frontMatterOpen: true,
    });

    memory.setCollapsed("a.md", []);
    memory.setFrontMatterOpen(false);
    expect(memory.state(undefined, 16_384)).toEqual({});
  });

  it("keeps the 50 most recently changed documents within the contract's bounds", () => {
    const memory = new ReaderMemory();
    for (let index = 0; index < MAX_REMEMBERED_DOCUMENTS + 5; index += 1) memory.setCollapsed(`doc-${index}.md`, ["h"]);
    memory.setCollapsed("doc-6.md", ["moved"]);
    memory.setCollapsed("/absolute.md", ["refused"]);
    memory.setCollapsed("ids.md", ["x".repeat(MAX_HEADING_ID_LENGTH + 1), ...Array.from({ length: 300 }, (_, i) => `id-${i}`)]);

    const state = memory.state(undefined, Number.MAX_SAFE_INTEGER);
    const paths = Object.keys(state.collapsedHeadings!);
    expect(paths).toHaveLength(MAX_REMEMBERED_DOCUMENTS);
    expect(paths).not.toContain("doc-5.md");
    expect(paths[0]).toBe("doc-7.md");
    expect(paths.slice(-2)).toEqual(["doc-6.md", "ids.md"]);
    expect(state.collapsedHeadings!["ids.md"]).toHaveLength(MAX_COLLAPSED_PER_DOCUMENT);
    expect(state.collapsedHeadings!["ids.md"]![0]).toBe("id-0");
  });

  it("leaves the least recently changed documents out to fit the byte budget", () => {
    const memory = new ReaderMemory();
    for (let index = 0; index < 20; index += 1) memory.setCollapsed(`folder/document-${index}.md`, ["a-heading-id"]);
    const budget = 600;
    const state = memory.state({ files: { width: 280, collapsed: false } }, budget);

    expect(rememberedStateBytes(state)).toBeLessThanOrEqual(budget);
    const paths = Object.keys(state.collapsedHeadings!);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.at(-1)).toBe("folder/document-19.md");
    expect(state.layout).toEqual({ files: { width: 280, collapsed: false } });
  });

  it("restores a remembered state unless the person changed something first", () => {
    const remembered = { collapsedHeadings: { "a.md": ["x"] }, frontMatterOpen: true };
    const fresh = new ReaderMemory();
    fresh.restore(remembered);
    expect([...fresh.collapsed("a.md")]).toEqual(["x"]);
    expect(fresh.frontMatterOpen()).toBe(true);

    const busy = new ReaderMemory();
    busy.setCollapsed("b.md", ["y"]);
    busy.restore(remembered);
    expect(busy.collapsed("a.md").size).toBe(0);
    expect([...busy.collapsed("b.md")]).toEqual(["y"]);
    busy.restore(null);
    expect([...busy.collapsed("b.md")]).toEqual(["y"]);
  });
});
