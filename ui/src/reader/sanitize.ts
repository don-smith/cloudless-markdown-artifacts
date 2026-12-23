// Adapted from mdhere@790e6b0:src/lib/markdown/sanitize.ts
// Changes: the reader's own `data-*` attributes; `cloudless:` internal links are allowed, as the
// Cloudless Documents Package allows them (documents-package/ui/src/markdown.ts), and MD Here's
// `mdhere-asset:` scheme is gone because images load through `ReaderSource`; `style` attributes
// and `<style>` elements are forbidden, because the Package frame's `style-src` refuses them.
import DOMPurify from 'dompurify';

export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['data-path', 'data-fragment', 'data-asset-path', 'data-image-unavailable', 'tabindex', 'target'],
    ALLOW_DATA_ATTR: true,
    FORBID_TAGS: ['style'],
    FORBID_ATTR: ['style'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|cloudless):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i
  });
}
