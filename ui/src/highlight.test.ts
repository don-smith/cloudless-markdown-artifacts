// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { HIGHLIGHT_LANGUAGES, SHIKI_VARIABLES, highlight, tokenClass } from "./highlight";
import { CODE_STYLES } from "./styles/code";

describe("tokenClass", () => {
  it("gives each theme variable its own stable class", () => {
    expect(tokenClass("var(--shiki-foreground)")).toBe("shk-0");
    expect(tokenClass("var(--shiki-token-keyword)")).toBe("shk-6");
    expect(tokenClass("VAR(--shiki-token-inserted)")).toBe("shk-13");
    const classes = SHIKI_VARIABLES.map((variable) => tokenClass(`var(${variable})`));
    expect(new Set(classes).size).toBe(SHIKI_VARIABLES.length);
  });

  it("gives no class to a colour the theme never emits", () => {
    expect(tokenClass(undefined)).toBeUndefined();
    expect(tokenClass("#ff0000")).toBeUndefined();
    expect(tokenClass("var(--shiki-token-unknown)")).toBeUndefined();
    expect(tokenClass("var(--cloudless-color-text)")).toBeUndefined();
  });

  it("is backed by a stylesheet rule for every class", () => {
    SHIKI_VARIABLES.forEach((variable, index) => {
      expect(CODE_STYLES).toContain(`.shk-${index} { color: var(${variable}); }`);
    });
  });
});

describe("the code stylesheet", () => {
  it("defines every Shiki variable from Cloudless tokens or light-dark() pairs", () => {
    for (const variable of SHIKI_VARIABLES) {
      const definition = new RegExp(`${variable}:\\s*([^;]+);`).exec(CODE_STYLES)?.[1];
      expect(definition, variable).toBeDefined();
      expect(definition, variable).toMatch(/var\(--cloudless-|light-dark\(/);
    }
  });
});

describe("highlight", () => {
  it("renders TypeScript as class-named token spans with no inline style", async () => {
    const pre = await highlight("const answer: number = 42; // done", "ts");

    expect(pre).not.toBeNull();
    expect(pre!.className).toBe("shiki");
    expect(pre!.dataset.language).toBe("ts");
    const code = pre!.querySelector("code")!;
    expect(code.textContent).toBe("const answer: number = 42; // done");
    const spans = [...code.querySelectorAll(".line > span")];
    expect(spans.length).toBeGreaterThan(5);
    expect(pre!.querySelectorAll("[style]")).toHaveLength(0);
    const keyword = spans.find((span) => span.textContent === "const")!;
    expect(keyword.classList.contains(tokenClass("var(--shiki-token-keyword)")!)).toBe(true);
    const comment = spans.find((span) => span.textContent?.includes("// done"))!;
    expect(comment.classList.contains(tokenClass("var(--shiki-token-comment)")!)).toBe(true);
    for (const span of spans) {
      for (const name of span.classList) expect(name).toMatch(/^shk-(?:\d+|[ibus])$/);
    }
  });

  it("keeps every line, including empty ones", async () => {
    const source = 'fn main() {\n\n    println!("hi");\n}';
    const pre = await highlight(source, "rust");

    expect(pre!.querySelectorAll(".line")).toHaveLength(4);
    expect(pre!.querySelector("code")!.textContent).toBe(source);
  });

  it.each([...HIGHLIGHT_LANGUAGES, "js", "sh", "yml", "md", "rs", "TypeScript", " json "])(
    "highlights %s",
    async (language) => {
      const pre = await highlight("value", language);
      expect(pre, language).not.toBeNull();
    },
  );

  it.each(["", "cobol", "mermaid", "not a language"])("returns null for %j", async (language) => {
    expect(await highlight("value", language)).toBeNull();
  });

  it("highlights YAML, TOML and diff tokens with distinct classes", async () => {
    const yaml = await highlight("name: reader\ncount: 3", "yaml");
    const toml = await highlight('[package]\nname = "reader"', "toml");
    const diff = await highlight("-old\n+new", "diff");

    for (const pre of [yaml, toml, diff]) {
      const classes = new Set([...pre!.querySelectorAll("span span")].map((span) => span.className));
      expect(classes.size).toBeGreaterThan(1);
    }
    const inserted = [...diff!.querySelectorAll("span span")].find((span) => span.textContent?.includes("new"));
    expect(inserted?.classList.contains(tokenClass("var(--shiki-token-inserted)")!)).toBe(true);
  });
});
