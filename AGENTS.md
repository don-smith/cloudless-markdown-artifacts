# Working on Markdown Artifacts

This repository contains the standalone Cloudless Package `team.cloudless.markdown-artifacts`. Read this file before changing its contract, Backend, UI, persisted data, dependencies, or build output.

## MyFlow and Cloudless Workspaces

This repository uses MyFlow, an artifact-led development workflow. Two Cloudless Workspaces support it:

- **MyFlow** provides the MyFlow skill set. Its Markdown Artifacts Package shows and syncs the workstream artifacts.
- **Cloudless** holds this project's content: Backlog tickets, Documents, Exhibits and everything else.

The `myflow` command decides where artifacts are stored. Run `myflow map discover --cwd <git-root>` from any checkout to find this repository's map and workstreams, and read them from disk. Do not commit them here.

To get ready:

1. Join the MyFlow skill set in the **MyFlow** Workspace.
2. Run `myflow doctor`, and apply each fix it reports.

If `myflow` is not found, run `node <skill set folder>/skills/myflow/scripts/cli.mjs setup` once, then run `myflow doctor` again.

## The system this Package joins

Cloudless is a local-first, peer-to-peer team workspace. A team can use one desktop application while Packages provide separate product capabilities.

The Cloudless Core Runtime owns authority and behavior shared by Packages:

- Installation identity;
- Workspace creation and selection;
- canonical Workspace membership;
- Package lifecycle; and
- implementations of declared Semantic Capabilities.

The Cloudless Shell owns desktop navigation and Package UI mounting. The Package Host admits Package bytes, starts Package Backends, routes declared requests, supplies Workspace context and data paths, and supervises Backend processes.

This Package owns its product domain. That includes its request schemas, domain rules, validation, records, migrations, projections, policy, Backend behavior, and UI. Keep product-specific behavior here rather than expecting a change to the Cloudless Core Runtime, Shell, or Package Host.

## Runtime path

A normal request follows this path:

```text
Package UI
  -> mount-scoped PackageClient
  -> Cloudless Package Host
  -> supervised Package Backend
  -> Package-owned behavior or data
  -> response through the same declared contract
```

`ui-contract.json` defines the requests that may cross this path. Treat it as the shared boundary between the UI and Backend. Change the contract before implementing a new request on either side.

The contract declares the reader's operations: `root.get`, `root.set`, `root.clear`, `tree.snapshot`, `document.read`, `asset.read`, `story.open` and `story.close`, the subscriptions `picker.choose` and `changed`, and `ui_state.get` and `ui_state.put` for remembered UI state, all under `markdown-artifacts.`. One folder is mapped with the native folder chooser (`picker.choose`) or a typed path and stored as `root.json` (`schemaVersion: 1`) in the Package Data Directory. Mapping alone never enables sync. `tree.snapshot` pages a `.gitignore`-aware index of the folder. `document.read` returns a text file in UTF-8 chunks of at most 192 KiB, up to 10 MiB, and `asset.read` returns a listed image of at most 180,000 bytes as a `data:` URL; both refuse paths outside the mapped folder. Collapsed headings, the front-matter disclosure and the Files tree's expanded folders are remembered in activation memory through `ui_state`. The tree is kept as `folderTree`: a default for every folder and at most 512 exceptions, for one `rootId`, within its own 32 KB. Folders start collapsed, and opening a document expands the folders that contain it. While a folder is mapped and the Package is active, a recursive `notify` watcher and a 30-second rescan keep the index current, and `changed` sends `{revision, changedPaths, truncated}` after each rescan that found a change; the UI lists the tree again in place and re-reads the open document. An `.html` file opens as a story: `story.open` copies it, with the relative CSS, JavaScript and image files it references in its own folder or below, into `stories/<sha256 of path and modified time>/` in the Package Data Directory, adds the bridge script, and opens a `cloudless.content-views` 1.0 view that the UI shows in a sandboxed `cloudless-content:` frame; `story.close` closes it, and staged copies no open view uses are pruned to the 8 most recent. The Package writes into the mapped folder only after explicit opt-in through Settings. The Package has one bundled ESM UI entrypoint with a main view and a `settings` view, one UI contract, one Port Contract, no UI assets, and three Semantic Capabilities: `cloudless.content-views` 1.0 and `cloudless.synchronization.immutable-record-log` and `cloudless.synchronization.blobs` 1.2. The source manifest declares Backends for `aarch64-apple-darwin` and `x86_64-unknown-linux-gnu`; each build assembles only the native one.

## Private sync

The settings requests `sync.discover`, `sync.connect`, `sync.status`, and `sync.disconnect` bind one folder to a Person scope. Never fall back to Workspace data. `sync.json` v1 is local to a mapping. Preserve its creation token for uncertain retries, and use an independent writer ID in per-file version clocks. Compare disk changes with the last applied version, not just the latest received record. Preserve concurrent file contents and archive displaced bytes before replacement. Never infer deletion from an incomplete walk or from a newly ignored path. Reconcile `.gitignore` and `.ignore` as `markdown-artifacts.rules.v1` before ordinary files. Do not silently widen access to private local files. `sync.ignored` is a Settings-only inspection of relative paths on this device, not a Port or a source of sync records. Exclude VCS internals from both counts and sync. See the README for the isolated real Host test.

## Port Contract

`ports.json` declares `team.cloudless.markdown-artifacts` 1.0, which agents reach through the in-app Agent or the External Gateway once the Person switches each Port on. It only reads: `root.get` says whether a folder is mapped and its name (the full path only to a Person), `tree.list` pages the index with each entry's relative path, kind and size, `document.read` pages a listed Markdown, HTML or text file in UTF-8 pages of at most 96 KiB, and `asset.read` pages a listed image as base64 in 72 KiB pages. Both reads refuse paths outside the mapped folder as the UI does, and also refuse a file the index does not list with a kind they serve. Choosing or forgetting the folder, stories and UI state are never Ports. A Person actor must be this Installation's (`markdown-artifacts.actor_unauthorized` otherwise); an Agent actor is Host-derived and accepted. `backend/tests/ports.rs` checks every request and answer against `ports.json`; the assembler copies `ports.json` and fills in its digest.

## Project map

| Path | Responsibility |
|---|---|
| `cloudless.package.json` | Declares Package identity, compatibility, Backend artifacts, UI artifacts, the UI contract, assets, and required capabilities. |
| `ui-contract.json` | Contains closed JSON schemas for every UI request, response, subscription request, and event. |
| `ports.json` | The read-only Port Contract `team.cloudless.markdown-artifacts` 1.0 for agents: `runtime.guide`, `root.get`, `tree.list`, `document.read` and `asset.read`, all queries. |
| `backend/src/ports/` | Serves the Port Contract over the same mapping, path checks and index as the UI's reads, with the guide (`guide.md`). |
| `backend/src/lib.rs` | Owns domain behavior, lifecycle handling, validation, and Package data. |
| `backend/src/sync/` | Binding and lifecycle, Person-scoped SDK transport, file version clocks, reconciliation and no-follow filesystem operations. |
| `ui/src/private-sync.ts` | Settings confirmation, discovery, status and disconnect. |
| `backend/src/root.rs` | Checks the mapped folder and reads and writes `root.json`. |
| `backend/src/paths.rs` | Checks relative paths and resolves them under the canonical root. |
| `backend/src/index.rs` | Walks, classifies and orders the folder, tracks the listing revision, and pages `tree.snapshot`. |
| `backend/src/watch.rs` | Watches the mapped folder, rescans it after a 300 ms debounce and every 30 seconds, and broadcasts `changed`, adapted from Skill Sets. |
| `backend/src/read.rs` | Reads text files in UTF-8 chunks and listed images as `data:` URLs, with the size and encoding checks. |
| `backend/src/story.rs`, `story-bridge.js` | Stages an HTML story and the files it references for a content view, prunes staged copies, and the bridge script the staged story loads, adapted from MD Here. |
| `backend/src/picker.rs`, `picker_helper.rs` | The native folder chooser in a helper child process, lifted from Skill Sets. |
| `backend/src/main.rs` | Runs the folder chooser helper for `--markdown-artifacts-picker`, otherwise starts the Backend through the vendored SDK. Keep it thin. |
| `backend/tests/` | Exercises Backend behavior through the SDK test harness, with no protocol frames. |
| `ui/src/index.ts` | Mounts the Package UI, with its SDK panel layout, and communicates through the supplied `PackageClient`. |
| `ui/src/source.ts` | `ReaderSource`, the only data seam for rendering, and `FolderMapping`, both over the `PackageClient`. |
| `ui/src/settings.ts` | The settings view and the folder form it shares with the first-run prompt. |
| `ui/src/tree-view.ts` | The Files tree: ARIA tree keys, filter, Expand all and Collapse all, revealing the opened document, drawing only the rows in view. |
| `ui/src/folder-expansion.ts` | Which folders are expanded: a default and its exceptions, bounded for `ui_state`. |
| `ui/src/reader-view.ts` | The reader: rendered Markdown with sections and front matter, plain text, images, and read failures. |
| `ui/src/story-view.ts` | The story frame over a content view, and the checks on each message from it. |
| `ui/src/links.ts` | File and heading addresses, `files/<path>#<heading-id>`, and their validation. |
| `ui/src/reader-memory.ts` | Collapsed headings and the front-matter disclosure, bounded for `ui_state`. |
| `ui/src/highlight.ts`, `diagrams.ts` | Shiki code highlighting and Mermaid diagrams under the frame's `style-src`. |
| `ui/src/reader/` | Pure modules copied from MD Here, each with a provenance header: the Markdown renderer, sanitizer, front matter, sections, link resolver and story navigation. |
| `ui/src/testing/` | Test-only helpers: the `style-src` emulator, a Mermaid stand-in, and the setup that sanitizes with DOMPurify over jsdom. |
| `ui/src/styles.ts`, `ui/src/styles/` | Hold this Package's CSS, adopted into the mount and removed on unmount. |
| `ui/src/contract.generated.ts` | Generated request and response types. Regenerate it; never edit it. |
| `ui/src/index.test.ts` | Exercises UI behavior with the UI SDK's fake Package client. |
| `scripts/targets.mjs` | Selects the native Backend target and refuses any other. |
| `scripts/build-package.mjs` | Builds the native target (`npm run build`), with the Linux folder chooser unless `npm run build:headless`. |
| `scripts/assemble-package.mjs` | Assembles the native Backend, UI, contract, and manifest bytes into `dist/`. |
| `scripts/validate-dist.mjs` | Applies Package Admission's rules to `dist/` and smoke-launches the Backend. |
| `scripts/verify-vendor.mjs` | Fails when a vendored SDK file no longer matches recorded provenance. |
| `scripts/measure-root.mjs` | `npm run measure:root`: times a real folder (default `~/.myflow`) through the ignored `backend/tests/measure_root.rs` and `ui/measure/root.measure.ts`, on demand and never in `npm test`. |
| `vendor/cloudless/` | Contains the generated copies of the Package Process Protocol and SDK source used by this project. |
| `cloudless-authoring.json` | Records template, protocol, UI host, SDK provenance, and request namespace information. |
| `Cargo.lock` and `package-lock.json` | Lock this project's Rust and JavaScript dependency graphs. Commit both. |
| `dist/` | Generated Package Directory output. Never edit it by hand. |

The root Cargo and npm workspaces belong to this Package project. This project must build without a Cloudless checkout path.

## Design rules

### Start with the contract

For each product operation:

1. Give it a lowercase dotted name in `ui-contract.json`.
2. Define separate, closed request and response schemas.
3. Add Backend behavior and tests.
4. Add UI behavior and tests.
5. Build and inspect the final Package Directory.

Use IDs for stable domain choices and labels for presentation. Reject unknown fields where the contract allows. Version persisted schemas and plan migrations before changing stored records.

Do not add a request that bypasses the product model merely because it is convenient for the UI. Prefer a small operation that states user intent and lets the Backend enforce invariants.

### Keep domain behavior in the Backend

The Backend should own:

- domain rules and calculations;
- validation at trust boundaries;
- random seed or identifier creation when those values affect product meaning;
- persisted records and schema migrations;
- save-time verification and regeneration; and
- background work that must outlive a visible UI mount.

Prefer deterministic pure functions for rules that can be expressed that way. Test them with independent examples, invalid inputs, and boundary values.

When generated output includes a seed, revision, mode, or other value that is meant to affect the result, test the result itself. Use fixed inputs at the pure behavior seam and prove both directions: equal inputs produce equal output, and selected unequal inputs produce unequal output. A test is wrong if only metadata changes while the meaningful output stays fixed.


The Backend receives its Package Data Directory at activation, as `Activation::data_directory()`. Use that supplied path. Do not hard-code an application-data path, inspect Cloudless databases, or store Package records in the project directory.

A Package Data Directory belongs to one Package Identity, Workspace, and Installation. Data is not global across Workspaces. Cloudless does not inspect, migrate, back up, delete, synchronize, or share Package-owned files for you.

Keep lifecycle operations bounded. The vendored SDK handles the Package Process Protocol and control-frame machinery: build a `Router`, register typed handlers, and let the activation hook produce the state those handlers share. Do not hand-write protocol frames.

For confirmed setup, require selected process 1.1 and use `subscribe_confirmed`, or
`PortClientV3::live_query_confirmed` or `subscribe_event_confirmed`. An enqueue-only
subscription does not prove the listener is ready. A Provider subscription handler
must register its listener and initialize change filters before returning its
receiver. The SDK sends requested ready after that return, before values. Preserve
1.0 compatibility and refuse unsupported confirmation without a fake ready.

### Validate before you build

`npm run validate` applies Package Admission's manifest and UI contract rules to this project and prints the host's verdict, with the rule that failed and where. Run it after every contract or manifest change, before building. `npm run build` assembles `dist/` and then runs the same rules against the assembled Package Directory, with a Backend smoke launch.

### Blocking work and cancellation

Backend handlers run on an async runtime. Anything that blocks — a file read or write, SQLite, hashing, a directory walk — goes inside `ctx.blocking(...)`, which moves it off that runtime and hands the closure a cancellation token.

The host cancels a request, and the SDK cancels its token, when the caller cancels, when the request's deadline passes, and when the Package is suspended or disposed. Long work checks `cancel.is_cancelled()` and returns early. A handler that blocks the runtime freezes every other request, including the host's health checks.

### Errors

A Package error code is namespaced and stable: `markdown-artifacts.storage_failed`, not "error" and not a sentence. It reaches the Package UI unchanged, with `retryable` and bounded `details`, so the UI can tell "try again" from "this cannot work".

Mark an error `retryable` only when repeating the same request may succeed. Invalid input is not retryable; a failed write may be.

The SDK owns the codes that are not about this product: `package.not_active`, `package.unknown_operation`, `package.unknown_subscription`, `package.invalid_payload`, `package.blocking_task_failed`, and `cancelled`. Do not redefine them.

### Testing the Backend without frames

`backend/tests/` drives the Backend through `cloudless_package_sdk::testing::{HarnessBuilder, Harness}`: activate, request, subscribe, suspend, recover, dispose, shutdown — with a real temporary Package Data Directory and no hand-built frames. `assert_router_matches_contract` proves the router and `ui-contract.json` declare the same operations, so a contract change without a handler fails the tests.

### Typed UI requests

The UI calls `typedPackageClient<PackageContract>(context.client)`, whose types come from `ui-contract.json` through `cloudless-contract-types`. Change the contract first, then run `npm run contract-types --workspace generated-package-ui` to regenerate `ui/src/contract.generated.ts` and commit it. `npm run typecheck` fails when the committed types are stale, and the UI cannot name an operation or build a payload the contract does not describe.

Adopt Package CSS with `adoptPackageStyles(context.root, ...)` and drop it in the unmount. Present a failure with `describePackageError(error)`, and ignore an aborted request with `isAbortError(error)`.

### Panels and remembered UI state

The UI lays out one left panel, Files, beside the main view with the UI SDK's `createPanelLayout`, styled by `installPackageUiKit`. Every Package panel collapses to a strip, expands on a strip click, resizes by pointer and keyboard, and overlays the main view in a narrow frame. Add panels with more `PanelSpec` entries rather than writing your own resize or collapse code.

The layout is plain data the Package owns. `createRememberedState` saves it, debounced and size-bounded, through `markdown-artifacts.ui_state.put`, and the UI restores it from `markdown-artifacts.ui_state.get` after mount. The Backend keeps that state in activation memory only, so it survives a Package switch but not a restart. To remember more, such as a selection, add an optional field to `uiState` in `ui-contract.json` and to `UiState` in the Backend. A non-null `context.links.initialTarget` still wins over a remembered selection. Read the vendored UI SDK README for the panel, remembered-state and inline copy link APIs.

### Keep the UI mount-scoped

Export `mount(context)` from the ESM entrypoint and return an idempotent unmount function.

Use `context.root` for rendered content and `context.client` for Package requests. Clean up listeners, subscriptions, timers, and DOM nodes during unmount. Present loading and request failures explicitly.

The UI should own interaction and presentation, not durable product authority. Do not calculate canonical records in the UI. The UI runs in a sandboxed frame, so Tauri is unreachable, browser storage and the network are unavailable, and the Shell-owned DOM is out of reach; `context.client` and the optional SDK navigation interfaces are the supported ways out.

Use semantic controls and accessible names. Mark purely decorative content outside the accessibility tree. Test behavior through user-visible state and PackageClient requests rather than internal function calls.

### Internal Links

The vendored UI SDK describes mount contract 4. `context.package.tier` is Host-derived admission, not source kind: a local Team override remains Team. Feature-detect optional `context.links`; its absence does not prevent ordinary mounting.

Keep resource paths stable and Package-owned. Reserve the first `_` segment for Shell About and Configuration. Use full IDs, not names. This Package's resources are its listed files, addressed by their path relative to the mapped folder (`files/<path segments>`), with a heading id as the fragment (`ui/src/links.ts`), so a renamed or moved file has a new address. Read the vendored UI SDK README before adopting its parser, Markdown copy helpers, or linking API. A navigation handler observes cancellation, suppresses remembered selection when `initialTarget` exists, and completes on committed presentation rather than remote-content arrival. Report the current resource or null; never preflight rendered links. The Shell supplies copy identity/tier and owns the clipboard. No manifest target registry or new Port is needed.

### Treat P2P and capabilities as explicit dependencies

Cloudless is a P2P application, but that does not make Package records synchronized. Do not open direct peer connections or assume access to Core Runtime transport, identities, keys, membership state, databases, or secrets.

A Package uses Cloudless-owned authority only through versioned Semantic Capabilities declared in `cloudless.package.json` and granted by the host. Add a capability only when the product requires it. Define the behavior and failure cases before changing the manifest.

Package source, trust, Workspace enablement, synchronization, sharing, networking, and collaboration are separate decisions. A local registration provides none of them automatically.

## Artifact rules

`npm run build` creates `dist/team.cloudless.markdown-artifacts/`. That Package Directory is the unit Cloudless validates and runs. The assembler writes final sizes and lowercase SHA-256 digests after copying the final files.

Do not edit `dist/` after assembly. Any byte change makes the manifest declaration stale.

The assembler copies the native target's Backend executable, `ui/dist/index.js`, `ui-contract.json`, and `ports.json`. The manifest declares no assets. Keep the UI inside the single ESM bundle unless the product needs a different artifact shape.

If you add UI assets, another Backend, or another target platform, update all of the following together:

- `cloudless.package.json`;
- `scripts/assemble-package.mjs`;
- build dependencies and commands; and
- tests that verify final paths, permissions, sizes, and digests.

Do not add this project to the Cloudless Cargo or npm workspaces. Do not edit Cloudless application Package metadata for an installation-local Package.

## Vendored SDK policy

The source under `vendor/cloudless/` was copied from the Cloudless checkout that created this project. It makes the project independent of that checkout.

Treat vendored SDK files as external infrastructure. Do not modify them to implement Package behavior or to work around a contract mistake. Change Package code first. If an SDK defect blocks correct implementation, report the exact defect and the smallest upstream change needed.

`cloudless-authoring.json` records which checkout the copy came from — `sdkRevision`, `sdkRevisionDirty` — and a digest of every vendored tree. `npm run check:vendor` recomputes those digests as part of `npm test`, so a failure there means a vendored file was edited: restore it rather than weakening the check. From a Cloudless checkout, `npm run create:package -- --vendor-report <project>` reports which trees differ from that checkout, and changes nothing.

There is no supported in-place SDK upgrade yet. Cloudless SDK fixes do not arrive in this repository automatically. Preserve source notices, license metadata, relative dependency paths, and `cloudless-authoring.json` provenance.

## Security model

A Package Backend runs with the current user's ambient filesystem, network, and process authority. Process supervision is a recovery boundary, not a sandbox. Avoid unnecessary dependencies and operating-system access. Validate paths and untrusted input.

A Package UI runs in a sandboxed frame with an opaque origin. Tauri is unreachable, the Shell's DOM and storage are unreachable, and the frame's own policy denies network requests, nested frames, form navigation, and inline code. Treat the mount root and PackageClient as the supported interface. Frame isolation separates realms, not threads: a UI that blocks its thread freezes the Shell.

Review both Backend and UI dependencies before shipping or registering the Package.

## Working method for agents

Before editing:

1. Read `cloudless.package.json`, `ui-contract.json`, and `cloudless-authoring.json`.
2. Read the relevant Backend and UI tests.
3. Read the local SDK README for any interface you will use.
4. State the product behavior, ownership boundary, files to change, and tests to add.
5. Confirm whether the artifact shape or declared capabilities must change.

While editing:

- work only in this Package project;
- keep the contract, Backend, UI, and tests aligned;
- write a failing behavior test before production behavior when the seam is testable;
- use real temporary directories for persistence tests;
- keep lockfile changes deliberate; and
- do not weaken schemas, tests, permissions, or digest checks to make a build pass.

Before reporting completion, run:

```sh
npm run validate
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run lint` already runs `cargo fmt --all --check` and `cargo clippy`.

Then inspect `dist/team.cloudless.markdown-artifacts/` and report:

- which behavior changed;
- which contract operations changed;
- which persisted schema or migration changed;
- whether capabilities or artifact shape changed;
- the tests and checks that passed; and
- any remaining runtime or manual verification.

Do not claim synchronization, team sharing, sandboxing, another target platform, or compatibility beyond what the manifest and tests prove.
