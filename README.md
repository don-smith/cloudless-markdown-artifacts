# Markdown Artifacts

Markdown Artifacts is a Cloudless Package (`team.cloudless.markdown-artifacts`) that reads a folder on this computer. It lists the folder as a tree and shows its Markdown, text, image and HTML files in a themed reader. Mapping a folder is read-only by default. If you enable private sync, this Package also writes incoming changes to that folder.

Before you ask an AI agent to change the Package, have it read [`AGENTS.md`](AGENTS.md). That file explains the Cloudless runtime boundary, the contract-first workflow, data scope, artifact rules, the vendored SDK policy, the security model and the required checks.

## What it does

- **Files tree.** The Files panel lists the mapped folder, folders first, in natural order. You can filter it by name or path, use Expand all and Collapse all, and move through it with the arrow keys, Home, End, Enter and Space. Only the rows in view are drawn, so a large folder stays responsive. Folders start collapsed. The tree remembers which folders are open until you close Cloudless. Opening a document also opens the folders that contain it.
- **Reader.** Markdown shows with its front matter as "Document details", collapsible heading sections, highlighted code, Mermaid diagrams, tables, task lists and images from the folder. Other text files show as plain text. Image files show as images.
- **Addresses.** Each file and heading has a Cloudless link, `files/<path>#<heading>`. Relative links open the target file, Back and Forward move between documents, and each heading has a copy-link button.
- **Live refresh.** When files are created, changed, renamed or removed, the tree updates in place. The open document is read again and keeps its scroll position and collapsed sections.
- **HTML stories.** An `.html` file opens in a sandboxed content view, with the CSS, scripts and images it references in its own folder. Its links to other files in the folder open in the reader.

The Package keeps your choice of folder in its Package Data Directory. It never sends the absolute mapping path as part of sync. Sync uses one private scope per connected folder, not the Workspace record log.

## Map a folder

1. Open Markdown Artifacts in Cloudless.
2. On the first-run prompt, or in the Package's Settings, select **Choose folder…** and pick a folder. On a build without a folder chooser, type the folder's full path in **Folder path** and select **Save**.
3. Browse the folder in the Files panel. To stop reading a local folder, open Settings and select **Unmap folder**. This forgets the mapping without deleting files. Disconnect sync first if the folder is connected.

The folder must exist, be readable and be a folder. It must not contain the Package Data Directory, and must not be inside it.

### What is listed

- **Markdown:** `.md`, `.markdown`.
- **HTML:** `.html`, `.htm`.
- **Text:** `.txt`, `.json`, `.jsonl`, `.yaml`, `.yml`, `.toml`, `.csv`, `.log`, `.diff`, `.patch`, `.sh`, `.py`, `.rs`, `.ts`, `.js`, `.css`.
- **Images:** `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.bmp`, `.svg`.

Hidden folders are listed. `.git`, `.hg` and `.svn` folders are skipped. Files matched by a `.gitignore` or `.ignore` file inside the mapped folder are skipped, even without a `.git` folder. Ignore files above the mapped folder are not read. Symbolic links are not followed. Empty folders, and folders with no listed files, are not shown.

## Sync a folder with your other devices

Use Cloudless with Person scopes (PR #42) on each device. For large folders, use a build with the blob lookup indexes (Core schema 30). Install this Package on each Installation. **Start with two separate disposable folders.** Do not use a live MyFlow store, a shared path, or a folder already managed by another sync tool for the first test.

1. On the first device, map the folder. In Settings, choose **Sync across my devices**. Review the path and how changes and deletions work. Choose **Start syncing this folder**. Expand **Sync settings** to see the folder ID.
2. On another device linked to the same Workspace Person, map a separate, preferably empty folder. Choose **Sync across my devices**. Match the ID from the first device and choose **Connect to this synced folder**. If the ID is missing, keep both devices online and choose **Check again**. Starting sync again creates a separate history.
3. Create a Markdown file on one device. Check its bytes on disk on the other. Edit it there and check the original device. Rename or delete a test file and check both folders. Sync runs in the active Backend even when the reader is not visible. A local status is not a receipt from another device.
4. To stop syncing this device, choose **Sync settings → Disconnect** and wait for **Local only**. This keeps the mapping and files. Other connected devices continue syncing. To edit both folders independently, disconnect both before editing either. Connecting again compares the folder with the existing history. A file removed while disconnected can return.

Settings updates automatically. The progress bar counts files, not bytes or scan steps. The total grows as this device learns about more files. **Up to date** means this device has applied the changes it knows about. It does not confirm that other devices have received them. Expand **View reasons** for exclusion counts and **Sync settings** for the recovery path. If a transfer stops, leave the mapping connected and reopen Cloudless. The Backend reloads saved progress and checks the folder against its history.

Sync includes the listed file types, including `.jsonl` and non-ignored hidden files. It skips symbolic links, hard-linked files, unsupported types, oversized files, and version-control directories. Missing or replaced mapped directories and incomplete walks pause reconciliation rather than publishing a mass deletion. A rename travels as a new file and a deletion, not one atomic operation. Empty folders and filesystem permissions do not sync.

`.gitignore` and `.ignore` sync as folder settings, including rules in subfolders. They do not appear in the reader or count toward the synced file total. On a new device, connect an empty folder and wait for the rules to arrive before adding files. Adding an ignore rule does not delete existing copies or remove earlier versions from sync history.

If an incoming rule change could expose previously ignored local files, sync pauses and names the rule file. Review your local rules and any incoming copy in `Cloudless Conflicts`. Move private files outside the folder before relaxing rules. Sync checks again automatically. If you change a rule locally, files it now allows can sync.

Expand **Ignored files** to check this device's folder rules, unsupported file types and symbolic links. Expand a group to see relative paths. Close and reopen the list to check again. The list omits version-control directories and their contents. Oversized files appear separately under **View reasons**.

Simultaneous edits keep a deterministic primary file and a separate copy under `Cloudless Conflicts/<content hash>/<relative path>`. This reserved directory is local, never published. To resolve a conflict, edit the primary file, or copy the other version over it. Concurrent edits take precedence over deletion. JSONL files sync as whole files, not merged lines.

Before a remote replacement or deletion, the receiving device backs up the displaced file under `recovery/<content hash>/<relative path>` in its Package Data Directory. Settings shows the recovery path while connected. Copy the desired version back into the mapped folder to restore it. Local backups and retained blob versions can grow over time. This is not a backup of every local edit.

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

## Install

Install the latest release with one command:

```sh
curl -fsSL https://raw.githubusercontent.com/don-smith/cloudless-package-ci/main/install-package.sh | sh -s cloudless-markdown-artifacts
```

The script downloads the build for your computer (macOS on Apple silicon, or Linux on x86_64), checks it against the release's `SHA256SUMS`, and unzips it into `~/cloudless/desktop/packages/team.cloudless.markdown-artifacts/`. It asks before it creates that folder. Then, in Cloudless, install the Package from that folder. To update, run the command again and reload the Package in Cloudless.

On a headless Linux Host, add `--headless`: it installs the build without GTK into `~/cloudless/headless/packages/`. There is no **Choose folder…** button there; type folder paths instead.

To install without the script:

1. Download the zip for your computer from the [latest release](https://github.com/don-smith/cloudless-markdown-artifacts/releases/latest).
2. Unzip it into `~/cloudless/desktop/packages/`, which gives `~/cloudless/desktop/packages/team.cloudless.markdown-artifacts/`.
3. On macOS, clear the download quarantine, or Gatekeeper blocks the unsigned Backend when Cloudless starts it:

   ```sh
   xattr -dr com.apple.quarantine ~/cloudless/desktop/packages/team.cloudless.markdown-artifacts
   ```

4. In Cloudless, install the Package from that folder.

Releases are built by the shared [Cloudless Package CI](https://github.com/don-smith/cloudless-package-ci) workflow. To release, set the same version in `cloudless.package.json` and `package.json`, run the **Package** workflow on `main` from the Actions tab, then push a `v<version>` tag.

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

The Package requires `cloudless.content-views` 1.0 for HTML stories and both `cloudless.synchronization.immutable-record-log` and `cloudless.synchronization.blobs` 1.2 for private sync. Older Hosts cannot admit this build. The read-only Port contract stays at 1.0. The Backend keeps the original `root.json` schema. A separate `sync.json` (version 1) records the opted-in mapping, directory identity, creation token, writer, private scope ID, and applied file hashes and version clocks. Disconnect removes that binding, not the folder.

### Run the real Host test without a release

After `npm run build`, set `CLOUDLESS` to a local Cloudless Git checkout with Person scopes and the large-folder fixes. From this Package directory, stage an isolated copy of the committed Host code. `git archive` does not include uncommitted changes.

```sh
export ARTIFACTS_DIST="$PWD/dist/team.cloudless.markdown-artifacts"
STAGE=$(mktemp -d "$PWD/target/host-check.XXXXXX")
git -C "$CLOUDLESS" archive HEAD | tar -x -C "$STAGE"
cp scripts/person-sync-smoke.rs "$STAGE/tests/system/tests/markdown_sync.rs"
(cd "$STAGE" && cargo test --locked -p cloudless-system-tests --test markdown_sync)
```

The test runs the assembled Backend with real Cloudless Hosts and loopback peers, not native windows. It uses disposable profiles and synthetic files. To test a large folder, run the following command in the same shell. It checks 11,022 files (335,612,181 bytes on disk, 9,670 distinct contents totaling 315,466,820 bytes). The fixture includes 42 files over 1 MiB, a 7 MB document and two additional oversized files that must stay local. The test restarts the receiver partway through, compares every synced file and verifies that disconnecting and unmapping keep files on disk. The optimized test profile does not publish anything.

```sh
(cd "$STAGE" && ARTIFACTS_SCALE=1 cargo test --release --locked -p cloudless-system-tests --test markdown_sync -- --nocapture)
```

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
