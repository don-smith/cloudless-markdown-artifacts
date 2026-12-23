// Adapted from mdhere@790e6b0:src/lib/markdown/renderer.ts
// Changes, so the renderer stays synchronous and the result obeys the Package frame's CSP:
// - Code fences become `<pre data-highlight="lang">` placeholders; the reader view highlights them
//   with `highlight.ts`, which is loaded lazily. Mermaid fences become `diagrams.ts`
//   placeholders, `<pre data-diagram="mermaid">`.
// - Images become `<img data-asset-path>` with no `src`; the reader view loads each through
//   `ReaderSource.asset`, so MD Here's synchronous `AssetUrl` hook is gone.
// - Table alignment is a class, not markdown-it's `style` attribute.
// - Relative links carry `data-path` and `data-fragment`; external `https:` links keep their
//   `href` and open in a new browsing context; internal `cloudless:` links keep their `href`
//   unencoded, as the Cloudless Documents Package does.
// - Heading ids are addresses (`files/<path>#<id>`). They travel as `data-heading-id` and become
//   `id`s after sanitizing (`applyHeadingIds`), because DOMPurify's clobbering guard drops ids
//   such as `body` or `title`. MD Here's slug is kept, bounded at 128 characters as Cloudless
//   Documents bounds its slugs, and a duplicate takes the first unused `-2`, `-3`… suffix.
import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';
import { isInternalLinkHref } from '@cloudless/package-ui-sdk';

import { extractFrontMatter } from './front-matter';
import { resolveDocumentLink, resolveImage } from './link-resolver';
import { sanitizeHtml } from './sanitize';
import type { RenderedDocument } from './types';

/** Fence languages drawn as diagrams rather than highlighted. */
const DIAGRAM_LANGUAGES = new Set(['mermaid', 'mmd']);

export class MarkdownRenderer {
  private constructor(private readonly parser: InstanceType<typeof MarkdownIt>) {}

  static create(): MarkdownRenderer {
    const parser = new MarkdownIt({ html: false, linkify: true, typographer: true }).use(
      taskLists,
      {
        enabled: true,
        label: true,
        labelAfter: true
      }
    );
    const escape = parser.utils.escapeHtml;
    const normalizeLink = parser.normalizeLink.bind(parser);
    parser.normalizeLink = (href) => (isInternalLinkHref(href) ? href : normalizeLink(href));
    const defaultLink = parser.renderer.rules.link_open;
    const defaultHeading = parser.renderer.rules.heading_open;

    parser.renderer.rules.s_open = () => '<del>';
    parser.renderer.rules.s_close = () => '</del>';

    parser.renderer.rules.heading_open = (tokens, index, options, environment, self) => {
      const token = tokens[index];
      const text = plainText(tokens[index + 1]);
      const allocated = (environment?.headingIds as Set<string> | undefined) ?? new Set<string>();
      token.attrSet(HEADING_ID_ATTRIBUTE, allocateHeadingId(headingId(text), allocated));
      token.attrSet('tabindex', '-1');
      return defaultHeading
        ? defaultHeading(tokens, index, options, environment, self)
        : self.renderToken(tokens, index, options);
    };

    parser.renderer.rules.link_open = (tokens, index, options, environment, self) => {
      const token = tokens[index];
      const destination = resolveDocumentLink(
        String(environment?.documentPath ?? ''),
        String(token.attrGet('href') ?? '')
      );
      if (destination.kind === 'document') {
        token.attrSet('href', '#');
        token.attrSet('data-path', destination.path);
        if (destination.fragment) token.attrSet('data-fragment', destination.fragment);
      } else if (destination.kind === 'external') {
        token.attrSet('href', destination.url);
        token.attrSet('target', '_blank');
        token.attrSet('rel', 'noopener noreferrer');
      } else if (destination.kind === 'internal') {
        token.attrSet('href', destination.href);
      } else {
        token.attrs = token.attrs?.filter(([name]) => name !== 'href') ?? [];
      }
      return defaultLink
        ? defaultLink(tokens, index, options, environment, self)
        : self.renderToken(tokens, index, options);
    };

    parser.renderer.rules.image = (tokens, index, options, environment, self) => {
      const token = tokens[index];
      const alternative = escape(self.renderInlineAsText(token.children ?? [], options, environment) || 'Image');
      const destination = resolveImage(
        String(environment?.documentPath ?? ''),
        String(token.attrGet('src') ?? '')
      );
      if (destination.kind !== 'asset') return unavailableImage(alternative);
      const title = token.attrGet('title');
      return `<img class="reader-image" data-asset-path="${escape(destination.path)}" alt="${alternative}"${
        title ? ` title="${escape(String(title))}"` : ''
      }>`;
    };

    parser.renderer.rules.fence = (tokens, index) => {
      const token = tokens[index];
      const language = token.info.trim().split(/\s+/, 1)[0] || 'text';
      const content = escape(token.content.replace(/\r?\n$/, ''));
      if (DIAGRAM_LANGUAGES.has(language.toLowerCase())) {
        return `<pre data-diagram="mermaid"><code class="language-${escape(language)}">${content}</code></pre>\n`;
      }
      return `<pre class="code-block" data-highlight="${escape(language)}"><code>${content}</code></pre>\n`;
    };

    for (const rule of ['th_open', 'td_open'] as const) {
      parser.renderer.rules[rule] = (tokens, index, options, _environment, self) => {
        const token = tokens[index];
        const alignment = /text-align:(left|right|center)/.exec(String(token.attrGet('style') ?? ''))?.[1];
        token.attrs = token.attrs?.filter(([name]) => name !== 'style') ?? null;
        if (alignment) token.attrJoin('class', `align-${alignment}`);
        return self.renderToken(tokens, index, options);
      };
    }

    return new MarkdownRenderer(parser);
  }

  render(markdown: string, documentPath: string): RenderedDocument {
    const { body, frontMatter } = extractFrontMatter(markdown);
    // Heading IDs are scoped to one rendered document, never an earlier document.
    const ids = new Set<string>();
    const html = this.parser.render(body, { documentPath, headingIds: ids });
    return { html: sanitizeHtml(html), diagnostics: [], frontMatter };
  }
}

/** MD Here's "Image unavailable" placeholder. */
export function unavailableImage(escapedAlternative: string): string {
  return `<span class="image-unavailable" data-image-unavailable="true" role="img" aria-label="Image unavailable: ${escapedAlternative}">Image unavailable: ${escapedAlternative}</span>`;
}

function plainText(token: { children?: Array<{ content: string }> | null } | undefined): string {
  return token?.children?.map((child) => child.content).join('') ?? '';
}

/** The attribute a heading's id travels in until `applyHeadingIds` makes it the `id`. */
export const HEADING_ID_ATTRIBUTE = 'data-heading-id';

/** The most Unicode scalars in a heading id, as Cloudless Documents bounds its slugs. */
export const MAX_HEADING_ID_SCALARS = 128;

/**
 * MD Here's heading slug: NFC, lower case, letters, numbers, `_` and `-` kept, whitespace runs
 * become `-`. It is bounded at 128 scalars, without a hyphen left at the cut, and an empty slug is
 * `section`. Every slug is a valid address fragment: non-empty, with no control characters.
 */
export function headingId(value: string): string {
  const normalized = value.normalize('NFC').toLocaleLowerCase().trim();
  const safe = normalized.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
  const scalars = [...safe];
  const bounded = scalars.length > MAX_HEADING_ID_SCALARS
    ? scalars.slice(0, MAX_HEADING_ID_SCALARS).join('').replace(/-+$/, '')
    : safe;
  return bounded || 'section';
}

/**
 * The id for a heading with slug `base`: `base` itself, or the first unused `base-2`, `base-3`…
 * in document order, so a literal "Foo 2" heading never shares an id with a second "Foo".
 */
export function allocateHeadingId(base: string, allocated: Set<string>): string {
  let id = base;
  for (let suffix = 2; allocated.has(id); suffix += 1) id = `${base}-${suffix}`;
  allocated.add(id);
  return id;
}

/** Makes each heading's `data-heading-id` its `id`. Call it on the sanitized, parsed article. */
export function applyHeadingIds(root: ParentNode): void {
  for (const heading of root.querySelectorAll<HTMLElement>(`[${HEADING_ID_ATTRIBUTE}]`)) {
    heading.id = heading.getAttribute(HEADING_ID_ATTRIBUTE) ?? '';
    heading.removeAttribute(HEADING_ID_ATTRIBUTE);
  }
}
