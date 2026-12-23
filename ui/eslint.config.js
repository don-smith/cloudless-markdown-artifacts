import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

/** The views render through `ReaderSource` alone, so a later source can replace the folder (AC6). */
const VIEW_FILES = ["src/reader-view.ts", "src/tree-view.ts", "src/story-view.ts", "src/reader/**/*.ts"];
const SOURCE_ONLY = "Views reach Package data only through `ReaderSource` in ./source.";

export default tseslint.config(
  { ignores: ["dist/**", "csp-harness/dist/**", "test-results/**", "playwright-report/**"] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: VIEW_FILES,
    ignores: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [{ group: ["**/contract.generated", "**/contract.generated.*"], message: SOURCE_ONLY }],
          paths: [
            {
              name: "@cloudless/package-ui-sdk",
              importNames: ["typedPackageClient", "PackageClient", "TypedPackageClient"],
              message: SOURCE_ONLY,
            },
            { name: "@cloudless/package-ui-sdk/testing", message: SOURCE_ONLY },
          ],
        },
      ],
    },
  },
);
