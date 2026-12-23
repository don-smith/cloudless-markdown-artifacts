// @vitest-environment jsdom
// Adapted from mdhere@790e6b0:src/lib/markdown/renderer.test.ts
// Changes: Vitest 5 with happy-dom; the renderer is synchronous and leaves highlighting, diagrams
// and image loading to the reader view, so those cases check placeholders; adds the table,
// internal-link and hostile-Markdown cases this copy needs; heading ids travel as
// `data-heading-id` and are applied after sanitizing, with the Phase 5 slug rule.
import { describe, expect, it, vi } from 'vitest';

import { MarkdownRenderer, applyHeadingIds, headingId } from './renderer';

describe('MarkdownRenderer', () => {
  it('renders GFM features while escaping raw HTML and unsafe protocols', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      '# Hello\n\n~~done~~\n\n- [x] task\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n<script>alert(1)</script> [bad](javascript:alert(1))',
      'guide.md'
    );

    expect(rendered.html).toContain('<del>done</del>');
    expect(rendered.html).toContain('<input');
    expect(rendered.html).toContain('<table>');
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('href="javascript:');
  });

  it('leaves only already-confined image paths for the reader to load', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      '![local](images/cover.png) ![remote](https://example.com/cover.png) ![traversal](../../cover.png)',
      'guides/guide.md'
    );

    expect(rendered.html).toContain('data-asset-path="guides/images/cover.png"');
    expect(rendered.html).toContain('alt="local"');
    expect(rendered.html).not.toContain('src=');
    expect(rendered.html.match(/data-image-unavailable="true"/g)).toHaveLength(2);
  });

  it('gives an image with a space or a non-ASCII name its real, decoded path', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render('![a](<my pic.png>) ![b](图/a.png) ![c](my%20pic.png)', 'docs/guide.md');

    expect(rendered.html.match(/data-asset-path="docs\/my pic.png"/g)).toHaveLength(2);
    expect(rendered.html).toContain('data-asset-path="docs/图/a.png"');
    expect(rendered.html).not.toContain('%');
  });

  it('rewrites local links without making the frame navigate', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render('[next](next.md#Part) [here](#Intro) [notes](../notes.txt)', 'docs/guide.md');

    expect(rendered.html).toContain('href="#" data-path="docs/next.md" data-fragment="Part"');
    expect(rendered.html).toContain('href="#" data-path="docs/guide.md" data-fragment="Intro"');
    expect(rendered.html).toContain('href="#" data-path="notes.txt"');
  });

  it('assigns deterministic, focusable IDs to headings', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      '# Héllo, world!\n\n## Héllo, world!\n\n# _A  heading_',
      'guide.md'
    );

    expect(rendered.html).toContain('<h1 data-heading-id="héllo-world" tabindex="-1">');
    expect(rendered.html).toContain('<h2 data-heading-id="héllo-world-2" tabindex="-1">');
    expect(rendered.html).toContain('<h1 data-heading-id="a-heading" tabindex="-1">');
  });

  it('gives a duplicate the first unused suffix, so a literal numbered heading never collides', () => {
    const renderer = MarkdownRenderer.create();
    const article = document.createElement('article');
    article.innerHTML = renderer.render('# Foo\n\n# Foo 2\n\n# Foo\n\n# Foo\n\n# !!!\n\n# ???', 'guide.md').html;
    applyHeadingIds(article);

    expect([...article.querySelectorAll('h1')].map((heading) => heading.id)).toEqual([
      'foo', 'foo-2', 'foo-3', 'foo-4', 'section', 'section-2'
    ]);
    expect(article.querySelector('[data-heading-id]')).toBeNull();
  });

  it('keeps a heading id that names a document property, which DOMPurify would drop', () => {
    const renderer = MarkdownRenderer.create();
    const article = document.createElement('article');
    article.innerHTML = renderer.render('# Body\n\n## Title\n\n## Cookie', 'guide.md').html;
    applyHeadingIds(article);

    expect([...article.querySelectorAll('h1, h2')].map((heading) => heading.id)).toEqual(['body', 'title', 'cookie']);
  });

  it('bounds a heading id at 128 characters without a trailing hyphen', () => {
    expect(headingId('a'.repeat(200))).toBe('a'.repeat(128));
    expect(headingId(`${'b'.repeat(127)} tail`)).toBe('b'.repeat(127));
    expect([...headingId('é'.repeat(300))]).toHaveLength(128);
  });

  it('marks Mermaid fences for diagrams and other fences for highlighting', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      '```mermaid\nflowchart LR\n  A --> B\n```\n\n```mmd\nflowchart LR\n  C --> D\n```\n\n```typescript\nconst answer: number = 42;\n```\n\n```\nplain <b>\n```',
      'guide.md'
    );

    const placeholders = rendered.html.match(/data-diagram="mermaid"/g) ?? [];
    expect(placeholders).toHaveLength(2);
    expect(rendered.html).toContain(
      '<code class="language-mermaid">flowchart LR\n  A --&gt; B</code>'
    );
    expect(rendered.html).toContain('<code class="language-mmd">flowchart LR\n  C --&gt; D</code>');
    expect(rendered.html).toContain(
      '<pre class="code-block" data-highlight="typescript"><code>const answer: number = 42;</code></pre>'
    );
    expect(rendered.html).toContain('<pre class="code-block" data-highlight="text"><code>plain &lt;b&gt;</code></pre>');
  });

  it('marks unavailable images and keeps only validated external links', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      '![remote](https://example.com/image.png) [safe](https://example.com) [unsafe](ftp://example.com)',
      'guide.md'
    );

    expect(rendered.html).toContain('data-image-unavailable="true"');
    expect(rendered.html).toContain('Image unavailable: remote');
    expect(rendered.html).not.toContain('src=""');
    expect(rendered.html).toContain('href="https://example.com/" target="_blank" rel="noopener noreferrer"');
    expect(rendered.html).not.toContain('href="ftp:');
  });

  it('keeps an internal cloudless link exactly as written', () => {
    const renderer = MarkdownRenderer.create();
    const href = 'cloudless://team.cloudless.documents.team/documents/abc#Some%20heading';
    const rendered = renderer.render(`[doc](${href})`, 'guide.md');

    expect(rendered.html).toContain(`<a href="${href}">doc</a>`);
  });

  it('aligns table cells with classes, never a style attribute', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render('| L | C | R |\n| :- | :-: | -: |\n| 1 | 2 | 3 |', 'guide.md');

    expect(rendered.html).not.toContain('style');
    expect(rendered.html).toContain('<th class="align-left">L</th>');
    expect(rendered.html).toContain('<td class="align-center">2</td>');
    expect(rendered.html).toContain('<td class="align-right">3</td>');
  });

  it('sanitizes hostile Markdown', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      [
        '<script>alert(1)</script>',
        '<img src=x onerror="alert(1)">',
        '[click](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>) [vb](vbscript:msgbox)',
        '![img](javascript:alert(1)) <a href="javascript:alert(1)">raw</a>',
        '<style>body{}</style> <div style="color:red">styled</div>',
        '[ok](<java\tscript:alert(1)>)',
      ].join('\n\n'),
      'guide.md'
    );
    const article = document.createElement('article');
    article.innerHTML = rendered.html;

    expect(article.querySelector('script, style, [style], [onerror]')).toBeNull();
    expect(article.querySelector('img')).toBeNull();
    for (const anchor of article.querySelectorAll('a')) {
      expect(anchor.getAttribute('href') ?? '').not.toMatch(/^\s*(?:javascript|data|vbscript)/i);
    }
    // Raw HTML shows as text.
    expect(article.textContent).toContain('<script>alert(1)</script>');
  });

  it('renders only the body for recognized front matter, but passes unclosed source through', () => {
    const renderer = MarkdownRenderer.create();
    const parser = Reflect.get(renderer, 'parser') as { render: (source: string) => string };
    const render = vi.spyOn(parser, 'render');

    const recognized = renderer.render('---\ntitle: Safe\n---\n# Body', 'guide.md');
    expect(render).toHaveBeenLastCalledWith('# Body', expect.anything());
    expect(recognized.frontMatter).toMatchObject({ kind: 'metadata' });
    expect(recognized.html).not.toContain('title: Safe');

    renderer.render('---\ntitle: Unclosed', 'guide.md');
    expect(render).toHaveBeenLastCalledWith('---\ntitle: Unclosed', expect.anything());
  });

  it('removes malformed closed front matter from HTML while retaining a warning model', () => {
    const renderer = MarkdownRenderer.create();
    const rendered = renderer.render(
      '---\ntitle: <script>alert(1)</script>\nitems: [\n---\n# Body',
      'guide.md'
    );

    // The id is applied after sanitizing (see applyHeadingIds), so DOMPurify never drops it.
    expect(rendered.html).toContain('<h1 data-heading-id="body" tabindex="-1">Body</h1>');
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.frontMatter).toEqual({
      kind: 'warning',
      source: 'title: <script>alert(1)</script>\nitems: [\n'
    });
  });
});
