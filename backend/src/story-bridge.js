// Adapted from mdhere@790e6b0:src-tauri/src/story/frame-init.js
//
// The story bridge. The Backend stages it beside an HTML story and loads it first in the story's
// <head>; authors do not import it. It runs only in a nested `cloudless-content:` frame, and talks
// to the reader in the Package frame through `postMessage`:
//
// - reader -> story `markdown-artifacts:story-palette` {palette}: theme variables
//   (`--story-*` and `color-scheme`) and zero-specificity default styles that use them;
// - reader -> story `markdown-artifacts:story-position` {fragment, scroll}: where to scroll;
// - story -> reader `markdown-artifacts:story-position` {fragment, scroll}: where it is now;
// - story -> reader `markdown-artifacts:story-navigation` {href}: a relative link to an HTML or
//   Markdown file was clicked. The reader resolves `href` against the story's own path and
//   validates it again; the frame cannot name anything else.
// - story -> reader `markdown-artifacts:story-focus-tree` {}: Escape was pressed.
//
// A relative link never navigates the frame itself: only the story's staged files are served.
(() => {
  if (window === window.top || location.protocol !== 'cloudless-content:') return;

  const PREFIX = 'markdown-artifacts:';
  const SEMANTIC_CSS = `/* Zero-specificity defaults leave authored story layout and styles in control. */
:where(html) { color-scheme: light; }
:where(body) {
  background: var(--story-background, #fbfaf6);
  color: var(--story-text, #24211c);
  font-family: var(--story-font-body, Georgia, serif);
  font-size: var(--story-text-size, 1.0625rem);
  line-height: var(--story-line-height, 1.62);
}
:where(a) { color: var(--story-link, #1d5c87); text-underline-offset: 2px; }
:where(button, input, select, textarea) { font: inherit; }
:where(:focus-visible) { outline: 2px solid var(--story-focus, #1d5c87); outline-offset: 2px; }
:where(h1, h2, h3, h4, h5, h6) { line-height: 1.2; }
:where(blockquote) {
  border-inline-start: 3px solid var(--story-border, #dcd5c7);
  padding-inline-start: 1rem;
}
:where(code, pre) { font-family: ui-monospace, Menlo, Consolas, monospace; }
:where(img) { max-inline-size: 100%; height: auto; }
`;

  const hasControl = (value) =>
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  const post = (message) => window.parent.postMessage(message, '*');

  const fragmentTarget = (fragment) =>
    document.getElementById(fragment) || document.getElementsByName(fragment)[0];

  const applyPalette = (palette) => {
    if (!palette || typeof palette !== 'object' || Array.isArray(palette)) return;
    const entries = Object.entries(palette);
    for (const [name, value] of entries) {
      if (typeof value !== 'string' || value.length > 256) return;
      if (name === 'color-scheme') {
        if (value !== 'light' && value !== 'dark') return;
      } else if (!/^--story-[a-z-]+$/.test(name)) return;
    }
    const root = document.documentElement;
    if (!root) return;
    for (const [name, value] of entries) root.style.setProperty(name, value);
    let style = document.getElementById('markdown-artifacts-story-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'markdown-artifacts-story-style';
      (document.head || root).prepend(style);
    }
    style.textContent = SEMANTIC_CSS.replace(
      ':where(html) { color-scheme: light; }',
      `:where(html) { color-scheme: ${palette['color-scheme'] === 'dark' ? 'dark' : 'light'}; }`
    );
  };

  const reportPosition = (fragment) =>
    post({ type: PREFIX + 'story-position', fragment, scroll: window.scrollY });
  const currentFragment = () => {
    try {
      return location.hash ? decodeURIComponent(location.hash.slice(1)) : null;
    } catch {
      return null;
    }
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === PREFIX + 'story-palette') {
      applyPalette(data.palette);
      return;
    }
    if (data.type !== PREFIX + 'story-position') return;
    const { fragment, scroll } = data;
    if (fragment !== null && (typeof fragment !== 'string' || hasControl(fragment))) return;
    if (typeof scroll !== 'number' || !Number.isFinite(scroll) || scroll < 0) return;
    const move = () => {
      const target = fragment ? fragmentTarget(fragment) : null;
      if (target) target.scrollIntoView();
      else window.scrollTo(0, scroll);
    };
    if (document.readyState === 'loading')
      document.addEventListener('DOMContentLoaded', move, { once: true });
    else move();
  });

  let pending = false;
  window.addEventListener(
    'scroll',
    () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        reportPosition(currentFragment());
      });
    },
    { passive: true }
  );
  window.addEventListener('hashchange', () => reportPosition(currentFragment()));

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    event.preventDefault();
    post({ type: PREFIX + 'story-focus-tree' });
  });

  const scrollToFragment = (event, fragment) => {
    const target = fragmentTarget(fragment);
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView();
    requestAnimationFrame(() => reportPosition(fragment));
  };

  document.addEventListener('click', (event) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self'))
      return;
    const href = anchor.getAttribute('href');
    if (!href) return;
    if (href.startsWith('#')) {
      if (href.length === 1) return;
      let fragment;
      try {
        fragment = decodeURIComponent(href.slice(1));
      } catch {
        event.preventDefault();
        return;
      }
      if (!fragment || hasControl(fragment)) {
        event.preventDefault();
        return;
      }
      scrollToFragment(event, fragment);
      return;
    }
    // Absolute, scheme and query links are left to the frame's own policy.
    if (
      href.startsWith('/') ||
      href.includes('?') ||
      href.includes('\\') ||
      /^[a-z][a-z\d+.-]*:/i.test(href)
    )
      return;
    // From here the link is relative: it never navigates the frame.
    event.preventDefault();
    const hash = href.indexOf('#');
    const rawPath = hash < 0 ? href : href.slice(0, hash);
    if (!rawPath || /%(?:2f|5c|00)/i.test(rawPath)) return;
    let path;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return;
    }
    if (hasControl(path)) return;
    const kind = /\.html$/i.test(path) ? 'html' : /\.(?:md|markdown)$/i.test(path) ? 'markdown' : null;
    if (!kind) return;
    // A link to this same page only scrolls: WebKit may not scroll on a parent-requested hash.
    try {
      const destination = new URL(href, location.href);
      if (kind === 'html' && destination.pathname === location.pathname) {
        if (destination.hash) scrollToFragment(event, decodeURIComponent(destination.hash.slice(1)));
        return;
      }
    } catch {
      return;
    }
    post({ type: PREFIX + 'story-navigation', href });
  });
})();
