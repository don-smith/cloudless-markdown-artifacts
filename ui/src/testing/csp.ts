/**
 * A test-only stand-in for the Package frame's `style-src` in happy-dom, which enforces no CSP.
 *
 * It records a refusal wherever WebKit would refuse one under `style-src cloudless-package:`:
 * - a `<style>` element added to a watched tree;
 * - a `style` attribute written with `setAttribute`/`setAttributeNS`, or by markup parsed into the
 *   live document through `innerHTML`;
 * - a `style` attribute that appears on a watched element without a CSSOM write.
 *
 * CSSOM writes (`style.setProperty`, `removeProperty`, `cssText`) are allowed, as the frame allows
 * them, even though they serialise into the `style` attribute.
 */

export type Refusal = Readonly<{ directive: "style-src-elem" | "style-src-attr"; detail: string }>;

export type CspEmulator = Readonly<{
  refusals: Refusal[];
  /** Waits for pending mutation records, then stops watching and restores the prototypes. */
  stop(): Promise<Refusal[]>;
}>;

function describe(node: Node): string {
  if (node.nodeType !== 1) return node.nodeName;
  const element = node as Element;
  const className = element.getAttribute("class");
  return className === null || className === "" ? element.localName : `${element.localName}.${className}`;
}

export function emulateStyleCsp(roots: readonly Node[]): CspEmulator {
  const refusals: Refusal[] = [];
  const cssom = new WeakSet<CSSStyleDeclaration>();
  let inCssom = 0;

  const declarationPrototype = CSSStyleDeclaration.prototype;
  const elementPrototype = Element.prototype;
  const originalSetProperty = declarationPrototype.setProperty;
  const originalRemoveProperty = declarationPrototype.removeProperty;
  const cssText = Object.getOwnPropertyDescriptor(declarationPrototype, "cssText");
  const originalSetAttribute = elementPrototype.setAttribute;
  const originalSetAttributeNS = elementPrototype.setAttributeNS;
  const innerHtml = Object.getOwnPropertyDescriptor(elementPrototype, "innerHTML");
  if (innerHtml?.set === undefined) throw new Error("The DOM has no Element.innerHTML setter to watch.");

  const throughCssom = <T>(declaration: CSSStyleDeclaration, write: () => T): T => {
    cssom.add(declaration);
    inCssom += 1;
    try {
      return write();
    } finally {
      inCssom -= 1;
    }
  };
  declarationPrototype.setProperty = function setProperty(this: CSSStyleDeclaration, ...args) {
    return throughCssom(this, () => originalSetProperty.apply(this, args));
  };
  declarationPrototype.removeProperty = function removeProperty(this: CSSStyleDeclaration, property: string) {
    return throughCssom(this, () => originalRemoveProperty.call(this, property));
  };
  if (cssText?.set !== undefined) {
    const setCssText = cssText.set;
    Object.defineProperty(declarationPrototype, "cssText", {
      ...cssText,
      set(this: CSSStyleDeclaration, value: string) {
        throughCssom(this, () => setCssText.call(this, value));
      },
    });
  }

  const live = (element: Element): boolean => element.ownerDocument === document;
  elementPrototype.setAttribute = function setAttribute(this: Element, name: string, value: string) {
    if (inCssom === 0 && live(this) && name.toLowerCase() === "style") {
      refusals.push({ directive: "style-src-attr", detail: `setAttribute on ${describe(this)}: ${value}` });
    }
    return originalSetAttribute.call(this, name, value);
  };
  elementPrototype.setAttributeNS = function setAttributeNS(
    this: Element,
    namespace: string | null,
    name: string,
    value: string,
  ) {
    if (inCssom === 0 && live(this) && !namespace && name.toLowerCase() === "style") {
      refusals.push({ directive: "style-src-attr", detail: `setAttributeNS on ${describe(this)}: ${value}` });
    }
    return originalSetAttributeNS.call(this, namespace, name, value);
  };
  const setInner = innerHtml.set;
  Object.defineProperty(elementPrototype, "innerHTML", {
    ...innerHtml,
    set(this: Element, markup: string) {
      const text = String(markup);
      if (live(this) && /<style[\s>]/iu.test(text)) {
        refusals.push({ directive: "style-src-elem", detail: `innerHTML on ${describe(this)}` });
      }
      if (live(this) && /\sstyle\s*=/iu.test(text)) {
        refusals.push({ directive: "style-src-attr", detail: `innerHTML on ${describe(this)}` });
      }
      setInner.call(this, text);
    },
  });

  const inspectAdded = (node: Node): void => {
    if (node.nodeType !== 1) return;
    const element = node as Element;
    for (const candidate of [element, ...element.querySelectorAll("*")]) {
      if (candidate.localName === "style") {
        refusals.push({ directive: "style-src-elem", detail: `<style> added under ${describe(candidate.parentNode ?? node)}` });
      } else if (candidate.hasAttribute("style") && !cssom.has((candidate as HTMLElement).style)) {
        refusals.push({ directive: "style-src-attr", detail: `${describe(candidate)} added with a style attribute` });
      }
    }
  };
  const handle = (records: readonly MutationRecord[]): void => {
    for (const record of records) {
      if (record.type === "childList") record.addedNodes.forEach(inspectAdded);
      else if (record.attributeName === "style") {
        const target = record.target as HTMLElement;
        if (target.hasAttribute("style") && !cssom.has(target.style)) {
          refusals.push({ directive: "style-src-attr", detail: `${describe(target)} style attribute without CSSOM` });
        }
      }
    }
  };
  const observer = new MutationObserver(handle);
  for (const root of roots) {
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
  }

  let stopped = false;
  return {
    refusals,
    async stop() {
      if (stopped) return refusals;
      stopped = true;
      await new Promise((resolve) => setTimeout(resolve, 0));
      handle(observer.takeRecords());
      observer.disconnect();
      declarationPrototype.setProperty = originalSetProperty;
      declarationPrototype.removeProperty = originalRemoveProperty;
      if (cssText !== undefined) Object.defineProperty(declarationPrototype, "cssText", cssText);
      elementPrototype.setAttribute = originalSetAttribute;
      elementPrototype.setAttributeNS = originalSetAttributeNS;
      Object.defineProperty(elementPrototype, "innerHTML", innerHtml);
      return refusals;
    },
  };
}
