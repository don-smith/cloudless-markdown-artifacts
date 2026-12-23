// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { parseDeclarations, withoutInlineStyles } from "./inline-styles";
import { emulateStyleCsp, type CspEmulator } from "./testing/csp";

const SVG = "http://www.w3.org/2000/svg";

let emulator: CspEmulator | undefined;

afterEach(async () => {
  await emulator?.stop();
  emulator = undefined;
  document.body.replaceChildren();
});

describe("parseDeclarations", () => {
  it("splits declarations and keeps priority", () => {
    expect(parseDeclarations("fill: #ECECFF; stroke:#9370DB ;stroke-width: 1px !important;")).toEqual([
      ["fill", "#ECECFF", ""],
      ["stroke", "#9370DB", ""],
      ["stroke-width", "1px", "important"],
    ]);
  });

  it("keeps semicolons inside quotes and parentheses", () => {
    expect(parseDeclarations('font-family: "a;b", sans-serif; background: url(data:x;y)')).toEqual([
      ["font-family", '"a;b", sans-serif', ""],
      ["background", "url(data:x;y)", ""],
    ]);
  });

  it("keeps custom properties and drops malformed declarations", () => {
    expect(parseDeclarations("--shiki-x: red; : nothing; no-colon; 1bad: x; empty: ; Fill: Blue")).toEqual([
      ["--shiki-x", "red", ""],
      ["fill", "Blue", ""],
    ]);
  });

  it("returns nothing for an empty attribute", () => {
    expect(parseDeclarations("")).toEqual([]);
    expect(parseDeclarations("  ;  ")).toEqual([]);
  });
});

describe("withoutInlineStyles", () => {
  it("turns style attribute writes into CSSOM declarations", async () => {
    const element = document.createElementNS(SVG, "rect");
    document.body.append(element);
    emulator = emulateStyleCsp([document.body]);

    await withoutInlineStyles(async () => {
      element.setAttribute("style", "fill: red; stroke-width: 2px");
      element.setAttributeNS(null, "style", "fill: blue");
      element.setAttribute("class", "node");
    });

    expect(await emulator.stop()).toEqual([]);
    expect(element.style.getPropertyValue("fill")).toBe("blue");
    // setAttribute replaces the whole attribute, so the earlier stroke-width is gone.
    expect(element.style.getPropertyValue("stroke-width")).toBe("");
    expect(element.getAttribute("class")).toBe("node");
  });

  it("drops <style> elements instead of inserting them", async () => {
    const svg = document.createElementNS(SVG, "svg");
    const group = document.createElementNS(SVG, "g");
    svg.append(group);
    document.body.append(svg);
    emulator = emulateStyleCsp([document.body]);

    await withoutInlineStyles(async () => {
      svg.insertBefore(document.createElement("style"), group);
      svg.appendChild(document.createElement("style"));
      svg.appendChild(document.createElementNS(SVG, "rect"));
    });

    expect(await emulator.stop()).toEqual([]);
    expect([...svg.children].map((child) => child.localName)).toEqual(["g", "rect"]);
  });

  it("parses innerHTML with inline styles outside the document", async () => {
    const group = document.createElementNS(SVG, "g");
    const div = document.createElement("div");
    document.body.append(group, div);
    emulator = emulateStyleCsp([document.body]);

    await withoutInlineStyles(async () => {
      group.innerHTML = '<text style="fill: #333; font-size: 12px">label</text><style>text{}</style>';
      div.innerHTML = '<span style="color: red">a</span> and <b>b</b>';
    });

    expect(await emulator.stop()).toEqual([]);
    const text = group.querySelector("text")!;
    expect(text.namespaceURI).toBe(SVG);
    expect(text.textContent).toBe("label");
    expect(text.style.getPropertyValue("font-size")).toBe("12px");
    expect(group.querySelector("style")).toBeNull();
    expect(div.textContent).toBe("a and b");
    expect(div.querySelector("span")!.style.getPropertyValue("color")).toBe("red");
  });

  it("restores the DOM after the last overlapping call, even when one fails", async () => {
    const setAttribute = Element.prototype.setAttribute;
    const insertBefore = Node.prototype.insertBefore;
    let releaseFirst: (() => void) | undefined;

    const first = withoutInlineStyles(() => new Promise<void>((resolve) => (releaseFirst = resolve)));
    const second = withoutInlineStyles(async () => {
      throw new Error("render failed");
    });
    await expect(second).rejects.toThrow("render failed");
    expect(Element.prototype.setAttribute).not.toBe(setAttribute);

    releaseFirst?.();
    await first;
    expect(Element.prototype.setAttribute).toBe(setAttribute);
    expect(Node.prototype.insertBefore).toBe(insertBefore);

    const element = document.createElement("p");
    element.setAttribute("style", "color: red");
    expect(element.getAttribute("style")).toBe("color: red");
  });
});
