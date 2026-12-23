// Adapted from mdhere@790e6b0:src/lib/story/navigation.test.ts
import { describe, expect, it } from "vitest";

import {
  STORY_MESSAGE,
  isStoryFocusTreeMessage,
  resolveStoryLink,
  validateStoryMessage,
  validateStoryPosition,
} from "./story-navigation";

const current = "guides/chapters/Start.html";

describe("story navigation", () => {
  it("resolves ordinary nested relative HTML and Markdown paths with encoded names and fragments", () => {
    expect(resolveStoryLink(current, "../../Guide%20Two.md#Part%20One")).toEqual({
      kind: "markdown",
      path: "Guide Two.md",
      fragment: "Part One",
    });
    expect(resolveStoryLink(current, "../Next.html")).toEqual({
      kind: "html",
      path: "guides/Next.html",
    });
    expect(resolveStoryLink(current, "#here")).toBeNull();
    expect(resolveStoryLink(current, "page%25.html#section")).toEqual({
      kind: "html",
      path: "guides/chapters/page%.html",
      fragment: "section",
    });
    for (const escape of ["2e", "2f"]) {
      expect(resolveStoryLink(current, `a%25${escape}.html`)).toEqual({
        kind: "html",
        path: `guides/chapters/a%${escape}.html`,
      });
    }
  });

  it("rejects unsupported destinations, malformed encodings, root escape and schemes", () => {
    for (const href of [
      "../../../out.md",
      "/home.md",
      "//example.com/a.md",
      "file:foo.md",
      "https://example.com/a.html",
      "javascript:alert(1)",
      "next.txt",
      "next.html?x=1",
      "%E0%A4%A.md",
      "%2fsecret.md",
      "a%2f.html",
      "%2e/next.html",
      "%5csecret.md",
      "%2e%2e/next.html",
      "bad%00.md",
    ]) {
      expect(resolveStoryLink(current, href)).toBeNull();
    }
    expect(resolveStoryLink(current, "%252fsecret.md")).toEqual({
      kind: "markdown",
      path: "guides/chapters/%2fsecret.md",
    });
    expect(resolveStoryLink(current, "%252e%252e/next.html")).toEqual({
      kind: "html",
      path: "guides/chapters/%2e%2e/next.html",
    });
  });

  it("accepts only an exact focus action from the current frame", () => {
    const frame = {} as Window;
    const action = { type: STORY_MESSAGE.focusTree };
    expect(isStoryFocusTreeMessage(frame, frame, action)).toBe(true);
    expect(isStoryFocusTreeMessage({} as Window, frame, action)).toBe(false);
    expect(isStoryFocusTreeMessage(frame, null, action)).toBe(false);
    expect(isStoryFocusTreeMessage(frame, frame, { ...action, command: "invoke" })).toBe(false);
    expect(isStoryFocusTreeMessage(frame, frame, { type: STORY_MESSAGE.navigation })).toBe(false);
  });

  it("validates the exact current frame and message shape, and resolves the link here", () => {
    const frame = {} as Window;
    const message = { type: STORY_MESSAGE.navigation, href: "../../Guide%20Two.md#Part%20One" };
    expect(validateStoryMessage(frame, frame, message, current)).toEqual({
      kind: "markdown",
      path: "Guide Two.md",
      fragment: "Part One",
    });
    expect(validateStoryMessage({} as Window, frame, message, current)).toBeNull();
    expect(validateStoryMessage(null, null, message, current)).toBeNull();
    for (const data of [
      null,
      [],
      "../../Guide%20Two.md",
      { ...message, path: "Guide Two.md" },
      { ...message, type: "mdhere:story-navigation" },
      { type: STORY_MESSAGE.navigation },
      { type: STORY_MESSAGE.navigation, href: 7 },
      { ...message, href: "#here" },
      { ...message, href: "../../../out.md" },
      { ...message, href: "https://example.com/a.md" },
    ]) {
      expect(validateStoryMessage(frame, frame, data, current)).toBeNull();
    }
    // Existence is deliberately deferred to the reader.
    expect(validateStoryMessage(frame, frame, { ...message, href: "missing.md" }, current)).toEqual({
      kind: "markdown",
      path: "guides/chapters/missing.md",
    });
  });

  it("validates position reports from the current frame", () => {
    const frame = {} as Window;
    const position = { type: STORY_MESSAGE.position, fragment: "Part One", scroll: 120 };
    expect(validateStoryPosition(frame, frame, position)).toEqual({ fragment: "Part One", scroll: 120 });
    expect(validateStoryPosition(frame, frame, { ...position, fragment: null })).toEqual({ fragment: null, scroll: 120 });
    expect(validateStoryPosition({} as Window, frame, position)).toBeNull();
    for (const data of [
      { ...position, scroll: -1 },
      { ...position, scroll: Number.NaN },
      { ...position, scroll: "1" },
      { ...position, fragment: 3 },
      { ...position, fragment: "a\u0007b" },
      { ...position, extra: true },
      { type: STORY_MESSAGE.position, scroll: 1 },
    ]) {
      expect(validateStoryPosition(frame, frame, data)).toBeNull();
    }
  });
});
