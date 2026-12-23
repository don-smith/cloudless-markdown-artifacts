/**
 * Vitest setup for every UI test file.
 *
 * DOMPurify cannot sanitize inside happy-dom: happy-dom's `Node.prototype.nodeName` getter answers
 * `""` (each subclass defines its own), and DOMPurify reads that getter, so every element looks
 * disallowed; its NodeIterator also loses its place when the current node is removed, so nodes
 * after a removed one are never checked. Browsers follow the DOM standard on both. So tests
 * sanitize with the real DOMPurify bound to a jsdom window, which does: sanitizing returns a
 * string, so the happy-dom document then parses exactly what a browser would be given.
 */
import { vi } from "vitest";

vi.mock("dompurify", async () => {
  const { JSDOM } = await import("jsdom");
  const { default: DOMPurify } = await vi.importActual<typeof import("dompurify")>("dompurify");
  return { default: DOMPurify(new JSDOM("<!doctype html><body></body>").window as unknown as Window & typeof globalThis) };
});
