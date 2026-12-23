import { formatInternalLink, parseInternalLink } from "@cloudless/package-ui-sdk";
import { describe, expect, it } from "vitest";

import { fromTarget, resourceLabel, toTarget } from "./links";

const IDENTITY = { packageIdentity: "team.cloudless.markdown-artifacts", tier: "team" } as const;

/** Formats a target as the Shell would, then parses it back, as a followed link arrives. */
function throughAddress(path: string, heading?: string) {
  const href = formatInternalLink({ ...IDENTITY, ...toTarget(path, heading) });
  const parsed = parseInternalLink(href);
  expect(parsed).not.toBeNull();
  return { href, address: fromTarget(parsed!) };
}

describe("toTarget", () => {
  it("puts a file under files/, one segment per path segment", () => {
    expect(toTarget("guides/a10.md")).toEqual({ segments: ["files", "guides", "a10.md"] });
    expect(toTarget("README.md", "usage")).toEqual({ segments: ["files", "README.md"], fragment: "usage" });
  });

  it("leaves out an empty heading", () => {
    expect(toTarget("README.md", "")).toEqual({ segments: ["files", "README.md"] });
  });
});

describe("fromTarget", () => {
  it.each([
    ["a plain path", "notes/plan.md", undefined],
    ["spaces", "my notes/a plan.md", "next-steps"],
    ["Unicode", "café/Ünïcode 文档.md", "héllo-world"],
    ["a # in a name", "issues/#12 fix.md", "c#-notes"],
    ["a ? and %", "odd/what?%20.md", undefined],
    ["a folder named _ below files", "_/notes.md", undefined],
  ])("round-trips %s through a formatted address", (_name, path, heading) => {
    const { href, address } = throughAddress(path, heading);
    expect(href.startsWith("cloudless://team.cloudless.markdown-artifacts.team/files/")).toBe(true);
    expect(address).toEqual(heading === undefined ? { kind: "file", path } : { kind: "file", path, fragment: heading });
  });

  it("treats no segments as the Package root", () => {
    expect(fromTarget({ segments: [] })).toEqual({ kind: "root" });
  });

  it.each([
    ["the reserved _ prefix", ["_", "about"]],
    ["another prefix", ["documents", "abc"]],
    ["files with no path", ["files"]],
    ["a .. segment", ["files", "..", "secret.md"]],
    ["a . segment", ["files", ".", "a.md"]],
    ["an empty segment", ["files", "", "a.md"]],
    ["a backslash", ["files", "a\\b.md"]],
    ["a slash inside a segment", ["files", "a/b.md"]],
    ["a NUL", ["files", "a\u0000.md"]],
    ["a control character", ["files", "a\u0007.md"]],
    ["an overlong path", ["files", "a".repeat(4097)]],
  ])("rejects %s as not found", (_name, segments) => {
    expect(fromTarget({ segments })).toEqual({ kind: "invalid" });
  });

  it("drops an empty fragment rather than naming a heading", () => {
    expect(fromTarget({ segments: ["files", "a.md"], fragment: "" })).toEqual({ kind: "file", path: "a.md" });
  });

  it("refuses a parsed .. address before it reaches the Backend", () => {
    // The SDK parser already refuses dot segments; an encoded one decodes to the same thing.
    expect(parseInternalLink("cloudless://team.cloudless.markdown-artifacts.team/files/%2E%2E/a.md")).toBeNull();
  });
});

describe("resourceLabel", () => {
  it("is the file name", () => {
    expect(resourceLabel("guides/a10.md")).toBe("a10.md");
    expect(resourceLabel("README.md")).toBe("README.md");
  });
});
