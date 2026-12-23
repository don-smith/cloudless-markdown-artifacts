// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"navigation":{"disableChildFrameNavigation":true}}}
import { createPackageRequestError } from "@cloudless/package-ui-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STORY_MESSAGE } from "./reader/story-navigation";
import type { ReaderSource, ReaderStory } from "./source";
import { createStoryView, type StoryView } from "./story-view";

const OPEN = "openStory";
const CLOSE = "closeStory";
const view = (index: number) => index.toString(16).padStart(32, "0");

type Call = { operation: typeof OPEN | typeof CLOSE; payload: { path: string } | { view: string }; signal?: AbortSignal };

/** A fake `ReaderSource` for stories: it records each call and opens numbered views. */
function fakeSource(overrides: { open?: (path: string) => Promise<ReaderStory> | ReaderStory } = {}) {
  let opened = 0;
  const calls: Call[] = [];
  const source: Pick<ReaderSource, "openStory" | "closeStory"> = {
    async openStory(path, signal) {
      calls.push({ operation: OPEN, payload: { path }, ...(signal === undefined ? {} : { signal }) });
      if (overrides.open !== undefined) return await overrides.open(path);
      opened += 1;
      const name = path.slice(path.lastIndexOf("/") + 1);
      return { view: view(opened), url: `cloudless-content://localhost/${view(opened)}/${name}` };
    },
    async closeStory(closed) {
      calls.push({ operation: CLOSE, payload: { view: closed } });
    },
  };
  return { source, calls };
}

let story: StoryView | undefined;
afterEach(() => {
  story?.dispose();
  story = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup(client = fakeSource()) {
  const onLink = vi.fn();
  const onFocusTree = vi.fn();
  const onFragment = vi.fn();
  story = createStoryView({ source: client.source, onLink, onFocusTree, onFragment });
  document.body.append(story.element);
  const frame = () => story!.element.querySelector("iframe");
  const send = (data: unknown, source: MessageEventSource | null = frame()?.contentWindow ?? null) =>
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  return { client, onLink, onFocusTree, onFragment, frame, send, story };
}

const calls = (client: ReturnType<typeof fakeSource>, operation: string) =>
  client.calls.filter((call) => call.operation === operation).map((call) => call.payload);

describe("story view", () => {
  it("opens a content view in a frame sandboxed before its source is set", async () => {
    const order: string[] = [];
    const setAttribute = Element.prototype.setAttribute;
    vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, name: string, value: string) {
      if (this instanceof HTMLIFrameElement) order.push(name);
      setAttribute.call(this, name, value);
    });
    const source = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src")!;
    vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(function (this: HTMLIFrameElement, value: string) {
      order.push("src");
      source.set!.call(this, value);
    });
    const { client, frame } = setup();

    expect(await story!.open("guides/Story.html")).toBe("shown");

    expect(calls(client, OPEN)).toEqual([{ path: "guides/Story.html" }]);
    const iframe = frame()!;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.src).toBe(`cloudless-content://localhost/${view(1)}/Story.html`);
    expect(order.indexOf("sandbox")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("sandbox")).toBeLessThan(order.indexOf("src"));
    expect(iframe.title).toBe("Story.html");
    expect(story!.element.querySelector(".reader-title")?.textContent).toBe("Story.html");
    expect(story!.current()).toBe("guides/Story.html");
    expect(iframe.hasAttribute("style")).toBe(false);
  });

  it("sends the palette and the position to the frame once it loads", async () => {
    const { frame } = setup();
    await story!.open("Story.html", { fragment: "Part One" });
    const post = vi.spyOn(frame()!.contentWindow!, "postMessage");

    frame()!.dispatchEvent(new Event("load"));

    const messages = post.mock.calls.map(([data]) => data as { type: string });
    expect(messages.map((message) => message.type)).toEqual([STORY_MESSAGE.palette, STORY_MESSAGE.position]);
    const palette = (messages[0] as unknown as { palette: Record<string, string> }).palette;
    expect(["light", "dark"]).toContain(palette["color-scheme"]);
    for (const name of Object.keys(palette)) expect(name).toMatch(/^(color-scheme|--story-[a-z-]+)$/);
    expect(messages[1]).toEqual({ type: STORY_MESSAGE.position, fragment: "Part One", scroll: 0 });

    story!.reveal("Other");
    expect(post.mock.calls.at(-1)?.[0]).toEqual({ type: STORY_MESSAGE.position, fragment: "Other", scroll: 0 });
  });

  it("follows a valid link message from its own frame and ignores every other message", async () => {
    const { onLink, onFocusTree, onFragment, send } = setup();
    await story!.open("guides/chapters/Start.html");
    const stranger = {} as Window;

    send({ type: STORY_MESSAGE.navigation, href: "../Next.md#Part%20One" }, stranger);
    send({ type: STORY_MESSAGE.navigation, href: "../Next.md#Part%20One" }, null);
    send({ type: STORY_MESSAGE.navigation, href: "../Next.md", path: "elsewhere.md" });
    send({ type: STORY_MESSAGE.navigation, href: "../../../out.md" });
    send({ type: STORY_MESSAGE.navigation, href: "https://example.com/a.md" });
    send({ type: "mdhere:story-navigation", href: "../Next.md" });
    send("../Next.md");
    send({ type: STORY_MESSAGE.focusTree }, stranger);
    send({ type: STORY_MESSAGE.position, fragment: "x", scroll: 4 }, stranger);
    expect(onLink).not.toHaveBeenCalled();
    expect(onFocusTree).not.toHaveBeenCalled();
    expect(onFragment).not.toHaveBeenCalled();

    send({ type: STORY_MESSAGE.navigation, href: "../Next.md#Part%20One" });
    expect(onLink).toHaveBeenCalledExactlyOnceWith("guides/Next.md", "Part One");
    send({ type: STORY_MESSAGE.navigation, href: "Other.html" });
    expect(onLink).toHaveBeenLastCalledWith("guides/chapters/Other.html", undefined);

    send({ type: STORY_MESSAGE.focusTree });
    expect(onFocusTree).toHaveBeenCalledOnce();

    send({ type: STORY_MESSAGE.position, fragment: "Intro", scroll: 40 });
    send({ type: STORY_MESSAGE.position, fragment: "Intro", scroll: 80 });
    expect(onFragment).toHaveBeenCalledExactlyOnceWith("guides/chapters/Start.html", "Intro");
    send({ type: STORY_MESSAGE.position, fragment: null, scroll: 0 });
    expect(onFragment).toHaveBeenLastCalledWith("guides/chapters/Start.html", undefined);
  });

  it("ignores messages from a frame it replaced", async () => {
    const { onLink, frame, send } = setup();
    await story!.open("a/One.html");
    const old = frame()!.contentWindow!;
    await story!.open("a/Two.html");

    send({ type: STORY_MESSAGE.navigation, href: "Next.md" }, old);
    expect(onLink).not.toHaveBeenCalled();
    send({ type: STORY_MESSAGE.navigation, href: "Next.md" });
    expect(onLink).toHaveBeenCalledExactlyOnceWith("a/Next.md", undefined);
  });

  it("closes its view when it opens another, closes, or is disposed", async () => {
    const { client, onLink, frame, send } = setup();
    await story!.open("One.html");
    await story!.open("Two.html");
    expect(calls(client, CLOSE)).toEqual([{ view: view(1) }]);

    const contentWindow = frame()!.contentWindow;
    story!.close();
    expect(calls(client, CLOSE)).toEqual([{ view: view(1) }, { view: view(2) }]);
    expect(frame()).toBeNull();
    expect(story!.current()).toBeNull();
    send({ type: STORY_MESSAGE.navigation, href: "Next.md" }, contentWindow);
    expect(onLink).not.toHaveBeenCalled();
    story!.close();
    expect(calls(client, CLOSE)).toHaveLength(2);

    await story!.open("Three.html");
    story!.dispose();
    expect(calls(client, CLOSE)).toEqual([{ view: view(1) }, { view: view(2) }, { view: view(3) }]);
    expect(story!.element.isConnected).toBe(false);
  });

  it("closes a view that arrives after a later open", async () => {
    let release: (() => void) | undefined;
    let count = 0;
    const client = fakeSource({
      open: (path) => {
        count += 1;
        const value = { view: view(count), url: `cloudless-content://localhost/${view(count)}/${path}` };
        return count === 1 ? new Promise<ReaderStory>((resolve) => { release = () => resolve(value); }) : value;
      },
    });
    const { frame } = setup(client);
    const first = story!.open("Slow.html");
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await story!.open("Fast.html")).toBe("shown");
    release!();
    expect(await first).toBe("superseded");
    await vi.waitFor(() => expect(calls(client, CLOSE)).toEqual([{ view: view(1) }]));
    expect(frame()!.src).toContain("/Fast.html");
  });

  it("passes the caller's signal to the source and treats its abort as superseded", async () => {
    const controller = new AbortController();
    const client = fakeSource({
      open: () => {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
    });
    setup(client);
    expect(await story!.open("Story.html", { signal: controller.signal })).toBe("superseded");
    expect(client.calls[0]?.signal).toBe(controller.signal);
  });

  it("shows why a story cannot open", async () => {
    const client = fakeSource({
      open: () => {
        throw createPackageRequestError({
          packageError: { code: "markdown-artifacts.story_unavailable", retryable: false, details: { reason: "too_large" } },
        });
      },
    });
    const { frame } = setup(client);
    expect(await story!.open("Big.html")).toBe("failed");
    expect(frame()).toBeNull();
    const alert = story!.element.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("This story cannot be shown");
  });
});
