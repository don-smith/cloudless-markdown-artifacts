# Markdown Artifacts guide

## What Markdown Artifacts is

Markdown Artifacts is a reader for one folder on this computer. The Person chooses the folder in the Markdown Artifacts settings in Cloudless. The folder holds Markdown documents, and also HTML, plain text and image files. Typical content is plans, notes, specifications and diagrams that coding agents and people wrote.

Through these Ports you can only read. You cannot choose, change or forget the folder, and nothing here writes to it. If no folder is chosen, or you need a different one, ask the Person to choose it in the app.

The folder belongs to this Person on this computer. It is not shared with the Workspace. An Agent reads the same files that the Person sees in the reader.

## Check the folder

Call `root.get`. When `configured` is false, no folder is chosen, and every other Port except this guide answers `markdown-artifacts.root_not_set`. `name` is the folder's name. Only a Person gets the full `path`; an Agent gets null.

## List the folder

Call `tree.list` without arguments for the first page. Each entry has:

- `path`: relative to the folder, with `/` between segments, such as `plans/launch.md`. Use it unchanged with `document.read` and `asset.read`.
- `kind`: `folder`, `markdown`, `html`, `text` or `image`.
- `size`: the file's size in bytes, or null for a folder.

Entries come in tree order: each folder before its contents, folders before files, in natural order (`a2` before `a10`). A page holds at most {tree_page} entries. When `nextOffset` is not null, call `tree.list` again with `offset` set to `nextOffset` and `revision` set to the `revision` of the first page. If the folder changed in between, you get `markdown-artifacts.revision_changed`: start again from offset 0.

The listing leaves out files that `.gitignore` or `.ignore` files ignore, version-control folders such as `.git`, empty folders, symbolic links that leave the folder, and file types the reader does not show. It lists at most {max_entries} entries; past that, `truncated` is true. `diagnostics` notes anything the listing skipped.

## Read a document

Call `document.read` with the `path` of a `markdown`, `html` or `text` entry. The answer gives one page of text of at most {page_kib} KiB, its byte `offset`, and `nextOffset`. While `nextOffset` is not null, call again with `offset` set to `nextOffset`, and join the pages in order. If `size` or `mtime` changes between pages, the file changed: start again from offset 0. A document is at most {max_document_mib} MiB.

HTML files are returned as their source text. They are not run.

## Read an image

Call `asset.read` with the `path` of an `image` entry. The answer gives `mediaType`, which comes from the file's bytes, not its name, the image's `size`, and up to {asset_page_kib} KiB of its bytes as `base64`. While `nextOffset` is not null, call again with `offset` set to `nextOffset`. Decode each page and join the bytes in order. An image is at most {max_image_bytes} bytes.

## Errors

- `markdown-artifacts.root_not_set`: no folder is chosen. Ask the Person to choose one in the app.
- `markdown-artifacts.root_unavailable`: the folder is gone or cannot be read now. Try again later, or ask the Person.
- `markdown-artifacts.root_invalid`: the stored choice cannot be used. Ask the Person to choose the folder again.
- `markdown-artifacts.outside_root`: the path is not a relative path inside the folder, such as one with `..`, a leading `/`, or a symbolic link that leaves the folder. `details.reason` says which.
- `markdown-artifacts.not_found`: the listing has no file of that kind at that path. List the folder again.
- `markdown-artifacts.not_text`: the file is not UTF-8 text.
- `markdown-artifacts.too_large`: the file is larger than the limit. `details` has `size` and `limit`.
- `markdown-artifacts.invalid_offset`: the offset was not one a page gave you, or the file changed. Start again from 0.
- `markdown-artifacts.revision_changed`: the folder changed while you listed it. List again from offset 0.
