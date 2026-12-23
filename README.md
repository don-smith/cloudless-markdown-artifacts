# Markdown Artifacts

Markdown Artifacts is a Cloudless Package (`team.cloudless.markdown-artifacts`) that reads a folder on this computer. It lists the folder as a tree and shows its Markdown, text, image and HTML files in a themed reader. It never writes into the folder.

Before you ask an AI agent to change the Package, have it read [`AGENTS.md`](AGENTS.md). That file explains the Cloudless runtime boundary, the contract-first workflow, data scope, artifact rules, the vendored SDK policy, the security model and the required checks.

## What it does

- **Files tree.** The Files panel lists the mapped folder, folders first, in natural order. You can filter it by name or path, use Expand all and Collapse all, and move through it with the arrow keys, Home, End, Enter and Space. Only the rows in view are drawn, so a large folder stays responsive.
- **Reader.** Markdown shows with its front matter as "Document details", collapsible heading sections, highlighted code, Mermaid diagrams, tables, task lists and images from the folder. Other text files show as plain text. Image files show as images.
- **Addresses.** Each file and heading has a Cloudless link, `files/<path>#<heading>`. Relative links open the target file, Back and Forward move between documents, and each heading has a copy-link button.
- **Live refresh.** When files are created, changed, renamed or removed, the tree updates in place. The open document is read again and keeps its scroll position and collapsed sections.
- **HTML stories.** An `.html` file opens in a sandboxed content view, with the CSS, scripts and images it references in its own folder. Its links to other files in the folder open in the reader.

The Package keeps your choice of folder in its Package Data Directory. It does not synchronize, share or send anything over the network.

## Map a folder

1. Open Markdown Artifacts in Cloudless.
2. On the first-run prompt, or in the Package's Settings, select **Choose folder…** and pick a folder. On a build without a folder chooser, type the folder's full path in **Folder path** and select **Save**.
3. Browse the folder in the Files panel. To map another folder, open Settings again. To remove the mapping, select **Clear**.

The folder must exist, be readable and be a folder. It must not contain the Package Data Directory, and must not be inside it.

### What is listed

- **Markdown:** `.md`, `.markdown`.
- **HTML:** `.html`, `.htm`.
- **Text:** `.txt`, `.json`, `.jsonl`, `.yaml`, `.yml`, `.toml`, `.csv`, `.log`, `.diff`, `.patch`, `.sh`, `.py`, `.rs`, `.ts`, `.js`, `.css`.
- **Images:** `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.bmp`, `.svg`.

Hidden folders are listed. `.git`, `.hg` and `.svn` folders are skipped. Files matched by a `.gitignore` or `.ignore` file inside the mapped folder are skipped, even without a `.git` folder. Ignore files above the mapped folder are not read. Symbolic links are not followed. Empty folders, and folders with no listed files, are not shown.

## Limits

| What | Limit | When the limit is passed |
|---|---|---|
| Entries in the tree (files and folders) | 50,000 | The tree stops there and says that it is incomplete. |
| Text file | 10 MiB, UTF-8 | "This file is too large to show", or "not UTF-8 text". |
| Image | 180,000 bytes | An image in a document shows as "Image unavailable"; an image file says it is too large. |
| Relative path | 4,096 bytes | The path is refused. |
| Story files staged with one HTML page | 1,000 files, 64 MiB in all, 16 MiB each | The story cannot be opened. |
| Story file types | `css`, `js`, `png`, `jpg`, `gif`, `webp`, referenced from the page's folder or below | Other references are left out. |
| Stories open at once | 32 | The Host refuses another view. |

The Backend reads text in chunks of at most 192 KiB, shorter when the text has many characters that JSON escapes, so each response stays within the Host's 256 KiB limit. It pages the tree in pages of about 200 KiB. A change is reported within about a second. The watcher waits 300 ms for edits to settle, and the whole folder is walked again every 30 seconds in case an event was missed.

## Build and check

Run these commands from this project, not from a Cloudless checkout. The qualified Node version is 24.20.0.

```sh
npm ci
npm run validate
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run validate` applies Package Admission's manifest and UI contract rules to the project. `npm run build` compiles the Backend and UI, assembles `dist/team.cloudless.markdown-artifacts/` with final sizes, SHA-256 digests and restricted file modes, and then validates that Package Directory and smoke-launches its Backend.

### Build targets

A build is always for the machine it runs on. The manifest declares two Backends:

- **`npm run build`** builds the native target: `aarch64-apple-darwin` on an Apple silicon Mac, or `x86_64-unknown-linux-gnu` on Linux. On Linux it enables the GTK folder chooser, which needs the GTK 3 development files. On macOS the AppKit folder chooser is always included.
- **`npm run build:headless`** builds Linux without GTK. There is no **Choose folder…** button; type the folder's path instead.

`npm run build -- --target <triple>` builds only if `<triple>` is this machine's target. Any other target is refused.

The Package declares the `cloudless.content-views` capability, which HTML stories use. It declares no other capabilities and no UI assets.

## Measure a real folder

`npm run measure:root` times the Package against a real folder. It is not part of `npm test`.

```sh
npm run measure:root                      # measures ~/.myflow
npm run measure:root -- /path/to/folder   # measures another folder
npm run measure:root -- /path/to/folder --out /tmp/measure
```

The command runs two steps:

1. `backend/tests/measure_root.rs`, an ignored Rust test in a release build. It drives the Backend through the SDK test harness and times the index, a Package start with every tree page, a rescan, and the chunked read of each Markdown file over 200 KB. It also times an edit on a temporary copy of the listed files.
2. `ui/measure/root.measure.ts`. It mounts the UI over the SDK's fake Package client, replays the recorded tree pages, and times the first tree, Expand all, and rendering each large file.

The folder is only read. The command checks this, prints a table against the targets (first tree under 3 s, Expand all under 1 s, the largest document under 2 s), and exits with status 1 if a target is missed. The UI step runs in happy-dom, which has no layout or paint, so its times only approximate the Shell's webview. A check in the Shell is the final evidence.

## Authoring provenance

This project was generated from foundation template version `2`. Its manifest allows Package Process Protocol `1.0`–`1.1`. `cloudless-authoring.json` records the highest supported process version `1.1`, UI host version `2`, the creating checkout's revision (`sdkRevision`, `sdkRevisionDirty`) and a digest of every vendored tree (`vendorDigests`).

The Rust and TypeScript SDK sources under `vendor/cloudless/` are copied from that checkout, with their licence metadata and source notices preserved. `npm run check:vendor` recomputes the digests, so this project's own tests report an edited vendored file. There is no supported in-place SDK upgrade: fixes to the Cloudless SDK do not reach this copy automatically.

## Source and policy boundaries

The Package is registered as an installation-local Package (Package Source `local`, shown as `Personal`). Source kind is separate from Package Trust. It does not grant Workspace enablement, synchronization, sharing, networking or collaboration.
