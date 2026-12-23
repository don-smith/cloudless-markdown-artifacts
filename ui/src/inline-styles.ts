/**
 * Inline styles under the Package frame's CSP.
 *
 * The frame's `style-src` refuses `<style>` elements and `style` attributes, while CSSOM
 * (`style.setProperty`) and constructed stylesheets are allowed. These helpers move inline
 * declarations into CSSOM, and keep a third-party renderer that writes inline styles (Mermaid)
 * from triggering refusals while it lays out.
 */

export type Declaration = readonly [property: string, value: string, priority: string];

/** Splits a `style` attribute into declarations, respecting quotes and parentheses. */
export function parseDeclarations(text: string): Declaration[] {
  const declarations: Declaration[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  const take = (end: number): void => {
    const declaration = text.slice(start, end);
    start = end + 1;
    const colon = declaration.indexOf(":");
    if (colon <= 0) return;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    let value = declaration.slice(colon + 1).trim();
    let priority = "";
    const important = /\s*!\s*important\s*$/iu.exec(value);
    if (important !== null) {
      value = value.slice(0, important.index).trim();
      priority = "important";
    }
    if (!/^-{0,2}[a-z][a-z0-9-]*$/u.test(property) || value === "") return;
    declarations.push([property, value, priority]);
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== null) {
      if (character === "\\") index += 1;
      else if (character === quote) quote = null;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") depth = Math.max(0, depth - 1);
    else if (character === ";" && depth === 0) take(index);
  }
  take(text.length);
  return declarations;
}

type Styled = Element & ElementCSSInlineStyle;

function hasInlineStyle(element: Element): element is Styled {
  return "style" in element && typeof (element as Partial<Styled>).style?.setProperty === "function";
}

// A DOM implementation may write the `style` attribute from CSSOM itself, as happy-dom does;
// `withoutInlineStyles` lets that write through.
let writingCssom = false;

/** Replaces every inline declaration of `element` with `declarations`, through CSSOM. */
export function applyDeclarations(element: Element, declarations: readonly Declaration[]): void {
  if (!hasInlineStyle(element)) return;
  const style = element.style;
  const outer = writingCssom;
  writingCssom = true;
  try {
    for (let index = style.length - 1; index >= 0; index -= 1) style.removeProperty(style.item(index));
    for (const [property, value, priority] of declarations) style.setProperty(property, value, priority);
  } finally {
    writingCssom = outer;
  }
}

/** Inline declarations removed from a tree, by element position in document order. */
export type DetachedStyles = ReadonlyMap<number, readonly Declaration[]>;

function treeElements(roots: readonly Node[]): Element[] {
  const elements: Element[] = [];
  for (const root of roots) {
    if (root instanceof Element || root.nodeType === 1) elements.push(root as Element);
    if ("querySelectorAll" in root) elements.push(...(root as ParentNode).querySelectorAll("*"));
  }
  return elements;
}

/**
 * Removes every `<style>` element and `style` attribute from `roots`, which must not be in a
 * document under the frame's CSP, and returns the declarations for `reattachStyles`.
 */
export function detachStyles(roots: readonly Node[]): DetachedStyles {
  for (const root of roots) {
    if ("querySelectorAll" in root) for (const style of [...(root as ParentNode).querySelectorAll("style")]) style.remove();
  }
  const detached = new Map<number, readonly Declaration[]>();
  treeElements(roots).forEach((element, index) => {
    const declarations = element.getAttribute("style");
    if (declarations === null) return;
    element.removeAttribute("style");
    const parsed = parseDeclarations(declarations);
    if (parsed.length > 0) detached.set(index, parsed);
  });
  return detached;
}

/** Applies `detached` declarations to the same positions in an imported copy of the tree. */
export function reattachStyles(roots: readonly Node[], detached: DetachedStyles): void {
  if (detached.size === 0) return;
  const elements = treeElements(roots);
  for (const [index, declarations] of detached) {
    const element = elements[index];
    if (element !== undefined) applyDeclarations(element, declarations);
  }
}

let guardDepth = 0;
let restore: (() => void) | undefined;

function isStyleElement(node: Node): boolean {
  return node.nodeType === 1 && (node as Element).localName === "style";
}

function innerHtmlDescriptor(): { owner: object; descriptor: PropertyDescriptor } | undefined {
  for (let owner: object | null = Element.prototype; owner !== null; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, "innerHTML");
    if (descriptor?.set !== undefined) return { owner, descriptor };
  }
  return undefined;
}

function install(): () => void {
  const elementPrototype = Element.prototype;
  const nodePrototype = Node.prototype;
  const original = {
    setAttribute: elementPrototype.setAttribute,
    setAttributeNS: elementPrototype.setAttributeNS,
    insertBefore: nodePrototype.insertBefore,
    appendChild: nodePrototype.appendChild,
  };
  const innerHtml = innerHtmlDescriptor();

  elementPrototype.setAttribute = function setAttribute(this: Element, name: string, value: string): void {
    if (!writingCssom && String(name).toLowerCase() === "style" && hasInlineStyle(this)) {
      applyDeclarations(this, parseDeclarations(String(value)));
      return;
    }
    original.setAttribute.call(this, name, value);
  };
  elementPrototype.setAttributeNS = function setAttributeNS(
    this: Element,
    namespace: string | null,
    name: string,
    value: string,
  ): void {
    const unqualified = namespace === null || namespace === "";
    if (!writingCssom && unqualified && String(name).toLowerCase() === "style" && hasInlineStyle(this)) {
      applyDeclarations(this, parseDeclarations(String(value)));
      return;
    }
    original.setAttributeNS.call(this, namespace, name, value);
  };
  // A `<style>` element would be refused; its rules are replaced by the Package's own stylesheet.
  nodePrototype.insertBefore = function insertBefore<T extends Node>(this: Node, node: T, child: Node | null): T {
    if (isStyleElement(node)) return node;
    return original.insertBefore.call(this, node, child) as T;
  };
  nodePrototype.appendChild = function appendChild<T extends Node>(this: Node, node: T): T {
    if (isStyleElement(node)) return node;
    return original.appendChild.call(this, node) as T;
  };
  if (innerHtml !== undefined) {
    const { owner, descriptor } = innerHtml;
    const setInner = descriptor.set!;
    Object.defineProperty(owner, "innerHTML", {
      ...descriptor,
      set(this: Element, markup: unknown) {
        const text = String(markup);
        if (!/style/iu.test(text) || this.ownerDocument === null) {
          setInner.call(this, text);
          return;
        }
        // Parse in an inert document, which has no CSP, then import without inline styles.
        const inert = document.implementation.createHTMLDocument("");
        const context = inert.createElementNS(this.namespaceURI, this.localName);
        setInner.call(context, text);
        const parsed = [...context.childNodes].filter((node) => !isStyleElement(node));
        const detached = detachStyles(parsed);
        const imported = parsed.map((node) => this.ownerDocument.importNode(node, true));
        this.replaceChildren(...imported);
        reattachStyles(imported, detached);
      },
    });
  }

  return () => {
    elementPrototype.setAttribute = original.setAttribute;
    elementPrototype.setAttributeNS = original.setAttributeNS;
    nodePrototype.insertBefore = original.insertBefore;
    nodePrototype.appendChild = original.appendChild;
    if (innerHtml !== undefined) Object.defineProperty(innerHtml.owner, "innerHTML", innerHtml.descriptor);
  };
}

/**
 * Runs `render` while inline styles written through the DOM become CSSOM declarations and
 * `<style>` elements are dropped, so a renderer that writes them causes no CSP refusal. The
 * frame's own prototypes are restored when the last overlapping call settles.
 */
export async function withoutInlineStyles<T>(render: () => Promise<T>): Promise<T> {
  if (guardDepth === 0) restore = install();
  guardDepth += 1;
  try {
    return await render();
  } finally {
    guardDepth -= 1;
    if (guardDepth === 0) {
      restore?.();
      restore = undefined;
    }
  }
}
