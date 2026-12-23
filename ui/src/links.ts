/**
 * Addresses of this Package's resources.
 *
 * A listed file is `files/<path segments…>`, with an optional heading id as the fragment:
 * `cloudless://team.cloudless.markdown-artifacts.<tier>/files/guides/plan.md#next-steps`. The
 * path is the file's path relative to the mapped folder, one segment per folder, so a renamed or
 * moved file has a new address. The first segment `_` belongs to the Shell, and every other
 * prefix is unknown here, so both are "not found".
 */
import type { LinkTarget } from "@cloudless/package-ui-sdk";

/** The first segment of every file address. */
export const FILES_SEGMENT = "files";

/** The longest relative path, in UTF-8 bytes, as the Backend's `paths` module allows. */
const MAX_PATH_BYTES = 4096;

const encoder = new TextEncoder();

/** What a target names. */
export type Address =
  | Readonly<{ kind: "root" }>
  | Readonly<{ kind: "file"; path: string; fragment?: string }>
  | Readonly<{ kind: "invalid" }>;

/** The address of the file at `path`, or of its heading `heading`. */
export function toTarget(path: string, heading?: string): LinkTarget {
  const segments = [FILES_SEGMENT, ...path.split("/")];
  return heading === undefined || heading === "" ? { segments } : { segments, fragment: heading };
}

/**
 * The file a target names, by the same rules the Backend applies to a relative path: no empty,
 * `.` or `..` segment, no backslash or control character, and at most 4096 bytes. Whether the
 * file is listed is for the caller to check.
 */
export function fromTarget(target: LinkTarget): Address {
  const [prefix, ...rest] = target.segments;
  if (prefix === undefined) return { kind: "root" };
  if (prefix !== FILES_SEGMENT || rest.length === 0 || !rest.every(validSegment)) return { kind: "invalid" };
  const path = rest.join("/");
  if (encoder.encode(path).length > MAX_PATH_BYTES) return { kind: "invalid" };
  const fragment = target.fragment;
  return fragment === undefined || fragment === "" ? { kind: "file", path } : { kind: "file", path, fragment };
}

/** The label a file's address is reported and copied with: its file name. */
export function resourceLabel(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

function validSegment(segment: string): boolean {
  return segment !== "" && segment !== "." && segment !== ".." && !/[/\\\p{Cc}]/u.test(segment);
}
