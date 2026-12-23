#!/usr/bin/env node
// Times the Package against a real folder, on demand. Not part of `npm test`.
//
//   npm run measure:root -- [folder] [--out <scratch folder>]
//
// The folder defaults to ~/.myflow and is only read. Two steps run in turn:
//
// 1. `backend/tests/measure_root.rs` (an ignored test, release build) drives the Backend through
//    the SDK test harness: the index, a Package start with the folder mapped and every
//    `tree.snapshot` page, a rescan, the chunked read of each Markdown file over 200 KB, and an
//    edit on a temporary mirror of the listed files. It records the pages and those files.
// 2. `ui/measure/root.measure.ts` mounts the real UI over the SDK's fake Package client, replays
//    the pages, and times the first tree, Expand all, and the reader on each large file. It runs
//    in happy-dom, which has no layout or paint: an approximation of the Shell's webview.
//
// It prints both reports and the targets, and exits 1 when a target is missed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TARGETS = Object.freeze({ firstTreeMs: 3000, expandAllMs: 1000, largestDocumentMs: 2000 });

function parse(argv) {
  let root = join(homedir(), ".myflow");
  let out;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--out") out = argv[++index];
    else root = argv[index];
  }
  return { root: resolve(root), out: resolve(out ?? mkdtempSync(join(tmpdir(), "markdown-artifacts-measure-"))) };
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) {
    console.error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal})`);
    process.exit(result.status ?? 1);
  }
}

const { root, out } = parse(process.argv.slice(2));
const env = { ...process.env, MEASURE_ROOT: root, MEASURE_OUT: out };
console.log(`Measuring ${root}; reports in ${out}`);

run(
  "cargo",
  [
    "test", "--release", "--locked", "-p", "cloudless-generated-package-backend",
    "--test", "measure_root", "--", "--ignored", "--nocapture",
  ],
  { cwd: project, env },
);
run("npx", ["vitest", "run", "--config", "vitest.measure.config.ts"], { cwd: join(project, "ui"), env });

const backend = JSON.parse(readFileSync(join(out, "backend.json"), "utf8"));
const ui = JSON.parse(readFileSync(join(out, "ui.json"), "utf8"));
const largest = backend.documents[0];
const largestUi = ui.documents.find((document) => document.path === largest?.path);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const ms = (value) => `${Math.round(value)} ms`;

const firstTree = backend.start.firstTreeMs + ui.tree.firstTreeMs;
const largestDocument = largest === undefined ? 0 : largest.ms + largestUi.shownMs;
const rows = [
  ["First tree shown", firstTree, TARGETS.firstTreeMs,
    `Backend start and ${backend.start.pages.length} pages ${ms(backend.start.firstTreeMs)} + UI ${ms(ui.tree.firstTreeMs)}`],
  ["Expand all", ui.tree.expandAllMs, TARGETS.expandAllMs, `${ui.tree.entries} entries, ${ui.tree.drawnRows} rows drawn`],
  ["Largest document rendered", largestDocument, TARGETS.largestDocumentMs,
    largest === undefined
      ? "no Markdown file over 200 KB"
      : `${largest.size} B: read ${ms(largest.ms)} + render ${ms(largestUi.shownMs)} (settled ${ms(largestUi.settledMs)})`],
];

console.log("\nTarget                     | Measured | Target  | Result | Detail");
console.log("---------------------------|----------|---------|--------|-------");
let missed = false;
for (const [name, value, target, detail] of rows) {
  const pass = value < target;
  missed ||= !pass;
  console.log(`${name.padEnd(27)}| ${ms(value).padEnd(9)}| ${ms(target).padEnd(8)}| ${(pass ? "pass" : "MISS").padEnd(7)}| ${detail}`);
}
console.log(`\nIndex: ${backend.entries} entries (${backend.files} files, ${backend.folders} folders), first walk ${ms(backend.index.firstScanMs)}, rescan (walk + diff) median ${ms(median(backend.index.rescanMs))}`);
console.log(`Edit to \`changed\` on a mirror of the listed files: ${ms(backend.mirror.editToChangedMs)} (includes the 300 ms debounce)`);
console.log(`Large Markdown reads: ${backend.documents.map((document) => ms(document.ms)).join(", ")}`);
console.log(`Folder unchanged by the measurement: ${backend.rootUnchanged}`);
console.log("UI timings come from happy-dom, without layout or paint: the Shell check is final.");
process.exit(missed ? 1 : 0);
