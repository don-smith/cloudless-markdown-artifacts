// Adapted from mdhere@790e6b0:src/lib/markdown/link-resolver.ts
// Changes: a relative link to any file is a document link, not only Markdown, because the reader
// shows every listed file kind and checks the target against the folder listing itself; and an
// internal `cloudless:` link is its own kind, kept for the Shell to follow; and an image path is
// percent-decoded, as a link path is, and refused if it holds a control character.
import { isInternalLinkHref } from '@cloudless/package-ui-sdk';

export type ResolvedLink =
  | { kind: 'document'; path: string; fragment?: string }
  | { kind: 'external'; url: string }
  | { kind: 'internal'; href: string }
  | { kind: 'inert' };

export type ResolvedImage = { kind: 'asset'; path: string } | { kind: 'unavailable' };

export function resolveDocumentLink(documentPath: string, target: string): ResolvedLink {
  if (target.startsWith('#')) {
    const fragment = decode(target.slice(1));
    return fragment === undefined
      ? { kind: 'inert' }
      : { kind: 'document', path: documentPath, fragment };
  }

  if (isInternalLinkHref(target)) return { kind: 'internal', href: target };
  const external = externalUrl(target);
  if (external) return { kind: 'external', url: external };
  const [pathPart, fragmentPart] = splitFragment(target);
  if (fragmentPart === undefined || pathPart === undefined) return { kind: 'inert' };
  const path = relativePath(documentPath, pathPart);
  if (!path) return { kind: 'inert' };
  const fragment = fragmentPart === '' ? undefined : decode(fragmentPart);
  return fragment === undefined && fragmentPart !== ''
    ? { kind: 'inert' }
    : { kind: 'document', path, fragment };
}

export function resolveImage(documentPath: string, target: string): ResolvedImage {
  if (hasScheme(target) || target.startsWith('/') || target.includes('#') || target.includes('?')) {
    return { kind: 'unavailable' };
  }
  // markdown-it percent-encodes an image source, so decode it to the real file name, as
  // `splitFragment` does for links. A decoded `/`, `..` or leading `/` is confined by
  // `relativePath`; a control character can name no listed file, so it is refused here.
  const decoded = decode(target);
  if (decoded === undefined || CONTROL_CHARACTER.test(decoded)) return { kind: 'unavailable' };
  const path = relativePath(documentPath, decoded);
  return path ? { kind: 'asset', path } : { kind: 'unavailable' };
}

// eslint-disable-next-line no-control-regex -- the point is to match control characters
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function splitFragment(target: string): [string | undefined, string | undefined] {
  const index = target.indexOf('#');
  const rawPath = index === -1 ? target : target.slice(0, index);
  if (!rawPath || rawPath.includes('?')) return [undefined, undefined];
  const path = decode(rawPath);
  return [path, index === -1 ? '' : target.slice(index + 1)];
}

function relativePath(documentPath: string, target: string): string | undefined {
  if (target.startsWith('/') || hasScheme(target)) return undefined;
  const parts = documentPath.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.pop()) return undefined;
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function externalUrl(target: string): string | undefined {
  if (!target.startsWith('https:')) return undefined;
  try {
    const url = new URL(target);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function hasScheme(target: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(target);
}

function decode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}
