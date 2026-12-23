/**
 * Renders the shared fixtures in WebKit under the Package frame's CSP and checks that nothing is
 * refused, every diagram has a size, and highlighted code takes its colours from the stylesheet,
 * following a switch between light and dark without a re-render.
 */
import { expect, test, type Page } from "@playwright/test";

import type { HarnessState } from "./main";
import { FRAME_DOCUMENT_CSP, HARNESS_CSP } from "./policy";

async function rendered(page: Page): Promise<HarnessState> {
  await page.goto("/");
  await page.waitForFunction(() => window.cspHarness?.done === true, undefined, { timeout: 60_000 });
  return page.evaluate(() => window.cspHarness);
}

test("the page is served with the Package frame's policy", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toBe(HARNESS_CSP);
  expect(HARNESS_CSP.replaceAll("'self'", "cloudless-package:")).toBe(FRAME_DOCUMENT_CSP);
});

test("fixtures render with no CSP violation and no style element", async ({ page }) => {
  const state = await rendered(page);

  expect(state.error).toBeNull();
  // WebKit enforces the policy itself: any refused `<style>` or `style` attribute is a violation.
  // A `style` attribute that CSSOM wrote is allowed, so the DOM is checked only for elements.
  expect(state.violations).toEqual([]);
  const styleElements = await page.evaluate(() => {
    const root = document.getElementById("mount")!.shadowRoot!;
    return [...document.querySelectorAll("style"), ...root.querySelectorAll("style")].length;
  });
  expect(styleElements).toBe(0);
  await expect(page.locator(".mermaid-diagram svg")).toHaveCount(3);
  await expect(page.locator(".shiki")).toHaveCount(3);
  await expect(page.locator("pre.plain")).toHaveCount(1);
});

test("every Mermaid diagram renders with a non-zero size", async ({ page }) => {
  const state = await rendered(page);
  expect(state.error).toBeNull();

  const diagrams = page.locator(".mermaid-diagram svg");
  await expect(diagrams).toHaveCount(3);
  await expect(page.locator(".mermaid-error")).toHaveCount(0);
  for (const diagram of await diagrams.all()) {
    const box = await diagram.evaluate((svg) => {
      const bbox = (svg as SVGSVGElement).getBBox();
      const rect = svg.getBoundingClientRect();
      return { width: bbox.width, height: bbox.height, shownWidth: rect.width, shownHeight: rect.height };
    });
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
    expect(box.shownWidth).toBeGreaterThan(0);
    expect(box.shownHeight).toBeGreaterThan(0);
  }
  for (const name of ["flowchart", "sequence", "class"]) {
    await expect(page.locator(`[data-fixture="${name}"] .mermaid-diagram svg text`).filter({ hasText: /\S/ }).first()).toBeVisible();
  }
});

test("highlighted code and diagrams follow the theme without a re-render", async ({ page }) => {
  const state = await rendered(page);
  expect(state.error).toBeNull();

  const colours = () =>
    page.evaluate(() => {
      const root = document.getElementById("mount")!.shadowRoot!;
      const spans = [...root.querySelectorAll('[data-fixture="typescript"] .line span')];
      const keyword = spans.find((span) => span.textContent === "export")!;
      const comment = spans.find((span) => span.textContent?.startsWith("//"))!;
      const node = root.querySelector('[data-fixture="flowchart"] .node rect, [data-fixture="flowchart"] .node path')!;
      return {
        keyword: getComputedStyle(keyword).color,
        comment: getComputedStyle(comment).color,
        node: getComputedStyle(node).fill,
      };
    });

  const light = await colours();
  expect(light.keyword).toBe("rgb(159, 53, 56)");
  expect(light.comment).toBe("rgb(90, 100, 117)");
  expect(light.node).toBe("rgb(244, 245, 247)");

  const before = await page.evaluateHandle(() =>
    [...document.getElementById("mount")!.shadowRoot!.querySelectorAll('[data-fixture="typescript"] .line span')].find(
      (span) => span.textContent === "export",
    ),
  );
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  const dark = await colours();
  expect(dark.keyword).toBe("rgb(255, 180, 171)");
  expect(dark.comment).toBe("rgb(164, 175, 191)");
  expect(dark.node).toBe("rgb(30, 35, 43)");
  // The same span: the colours changed through the stylesheet, not a re-render.
  expect(await before.evaluate((span) => span?.isConnected)).toBe(true);

  const after = await page.evaluate(() => window.cspHarness.violations);
  expect(after).toEqual([]);
});
