// Adapted from mdhere@790e6b0:src/lib/markdown/base-reader.css, with the typography of
// mdhere@790e6b0:src-tauri/themes/mdhere-light/reader.css. MD Here's theme colours are Cloudless
// theme tokens here, so the reader follows a Shell theme switch without a re-render.
/** The reader: toolbar, page, Markdown typography, sections, front matter and images. */
export const READER_STYLES = `
  .reader:has(> .reader-view) { padding: 0; }
  .reader-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .reader-toolbar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: .5rem 1rem;
    padding: .6rem 1rem;
    border-bottom: 1px solid var(--cloudless-color-border);
  }
  .reader-titles { display: flex; flex-direction: column; gap: .1rem; min-width: 0; }
  .reader-view .reader-title { margin: 0; font-size: 1.05rem; font-weight: 600; overflow-wrap: anywhere; }
  .reader-view .reader-titles p { margin: 0; }
  .reader-status:empty { display: none; }
  .reader-actions { display: flex; gap: .2rem; }
  .reader-actions[hidden] { display: none; }
  .reader-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
  }
  .reader-scroll:focus-visible { outline: 2px solid var(--cloudless-color-focus); outline-offset: -2px; }

  .reader-page {
    box-sizing: border-box;
    max-inline-size: 96ch;
    margin-inline: auto;
    padding: clamp(.75rem, 2vw, 2rem);
    padding-block-start: clamp(1rem, 3vw, 2.5rem);
    color: var(--cloudless-color-text);
    font-family: var(--cloudless-font-body);
    font-size: 1rem;
    line-height: 1.7;
  }
  .reader-content { min-inline-size: 0; overflow-wrap: anywhere; }
  .reader-content > :where(p, ul, ol, blockquote, h1, h2, h3, h4, h5, h6, dl) {
    max-inline-size: 72ch;
  }
  .reader-content :where(h1, h2, h3, h4, h5, h6) {
    margin-block: 2.2rem .7rem;
    color: var(--cloudless-color-text);
    font-weight: 650;
    line-height: 1.2;
    text-wrap: balance;
  }
  .reader-content h1 { margin-top: 0; font-size: 2.1rem; letter-spacing: -.02em; }
  .reader-content h2 {
    padding-top: .5rem;
    border-top: 1px solid var(--cloudless-color-border);
    font-size: 1.55rem;
  }
  .reader-content h3 { font-size: 1.25rem; }
  .reader-content h4 { font-size: 1.08rem; }
  .reader-content :where(h5, h6) {
    color: var(--cloudless-color-text-muted);
    font-size: .88rem;
    letter-spacing: .06em;
    text-transform: uppercase;
  }
  .reader-content p { margin-block: .85rem; }
  .reader-content :where(ul, ol) { padding-inline-start: 1.45rem; }
  .reader-content li { margin-block: .35rem; }
  .reader-content li::marker { color: var(--cloudless-color-text-muted); }
  .reader-content a {
    color: var(--cloudless-color-accent);
    text-decoration-thickness: .08em;
    text-underline-offset: .15em;
  }
  .reader-content a:not([href]) { color: inherit; text-decoration: underline dotted var(--cloudless-color-text-muted); }
  .reader-content a[data-missing] { cursor: not-allowed; }
  .reader-content blockquote {
    margin: 1.4rem 0;
    padding: .1rem 0 .1rem 1.2rem;
    border-inline-start: 3px solid var(--cloudless-color-border);
    color: var(--cloudless-color-text-muted);
  }
  .reader-content hr { border: 0; border-top: 1px solid var(--cloudless-color-border); margin-block: 2rem; }
  .reader-content :not(pre) > code {
    padding: .08em .28em;
    border-radius: var(--cloudless-radius-control);
    background: var(--cloudless-color-panel);
    font-family: var(--cloudless-font-mono);
    font-size: .88em;
    white-space: nowrap;
    overflow-wrap: normal;
    word-break: normal;
  }
  .reader-page pre {
    max-inline-size: 100%;
    overflow: auto;
  }
  .reader-content pre { margin: 1.4rem 0; }
  .reader-content pre.code-block,
  .reader-page pre.plain-text,
  .front-matter-warning pre {
    box-sizing: border-box;
    margin: 0;
    padding: .75rem 1rem;
    border: 1px solid var(--cloudless-color-border);
    border-radius: var(--cloudless-radius-control);
    background: var(--cloudless-color-panel);
    color: var(--cloudless-color-text);
    font-family: var(--cloudless-font-mono);
    font-size: .875rem;
    line-height: 1.5;
    tab-size: 2;
  }
  .reader-content pre.code-block { margin-block: 1.4rem; white-space: pre; }
  .reader-page pre.plain-text, .front-matter-warning pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  .reader-content pre > code, .reader-page pre.plain-text > code { font-family: inherit; }
  .reader-content .shiki { margin-block: 1.4rem; }
  .reader-content .mermaid-diagram { margin-block: 1.4rem; max-inline-size: 100%; }
  .reader-content .mermaid-error { color: var(--cloudless-color-danger); font-size: .9rem; }
  .reader-content table {
    display: block;
    max-inline-size: 100%;
    overflow-x: auto;
    border-collapse: collapse;
    margin-block: 1.2rem;
  }
  .reader-content :where(th, td) {
    padding: .35rem .7rem;
    border: 1px solid var(--cloudless-color-border);
    overflow-wrap: normal;
    word-break: normal;
  }
  .reader-content th { background: var(--cloudless-color-panel); text-align: left; }
  .reader-content .align-left { text-align: left; }
  .reader-content .align-center { text-align: center; }
  .reader-content .align-right { text-align: right; }
  .reader-content .contains-task-list { padding-inline-start: 0; list-style: none; }
  .reader-content .task-list-item input[type="checkbox"] { margin-inline-end: .5rem; vertical-align: baseline; }
  .reader-content :focus-visible { outline: 2px solid var(--cloudless-color-focus); outline-offset: 3px; }

  .reader-page img { display: block; max-inline-size: 100%; block-size: auto; }
  .reader-page img.image-loading {
    min-inline-size: 8rem;
    min-block-size: 4rem;
    border-radius: var(--cloudless-radius-control);
    background: var(--cloudless-color-panel);
  }
  .reader-image-page { display: flex; justify-content: center; }
  .image-unavailable {
    display: inline-block;
    padding: .3rem .6rem;
    border: 1px dashed var(--cloudless-color-border);
    border-radius: var(--cloudless-radius-control);
    color: var(--cloudless-color-text-muted);
    font-size: .9rem;
  }

  section[data-section] > [data-section-toggle] { cursor: pointer; }
  [data-section-toggle]::before {
    content: "▸";
    display: inline-block;
    margin-inline-end: .45em;
    color: var(--cloudless-color-text-muted);
    font-size: .65em;
    vertical-align: middle;
    transform: rotate(90deg);
    transition: transform .15s ease;
  }
  section[data-section][data-collapsed="true"] > [data-section-toggle]::before { transform: rotate(0deg); }
  .reader-content .cloudless-inline-copy-link {
    margin-inline-start: .4em;
    font-size: 1rem;
  }
  /* Scoped to reader sections: the SDK's side panel is also a section with data-collapsed, and its
     collapsed strip must stay visible. */
  section[data-section][data-collapsed="true"] > :not([data-section-toggle]) { display: none; }
  @media (prefers-reduced-motion: reduce) {
    [data-section-toggle]::before { transition: none; }
  }

  .front-matter {
    margin-block-end: 1.5rem;
    padding: .5rem .9rem;
    border: 1px solid var(--cloudless-color-border);
    border-radius: var(--cloudless-radius-panel);
    background: var(--cloudless-color-panel);
    font-size: .92rem;
  }
  .front-matter--warning { border-color: var(--cloudless-color-danger); }
  .front-matter-summary { cursor: pointer; font-weight: 600; }
  .front-matter-summary:focus-visible { outline: 2px solid var(--cloudless-color-focus); outline-offset: 2px; }
  .front-matter-tags { display: flex; flex-wrap: wrap; gap: .35rem; margin-block: .6rem .2rem; }
  .front-matter-tag {
    padding: .05rem .55rem;
    border-radius: 999px;
    background: color-mix(in srgb, var(--cloudless-color-accent) 18%, transparent);
    font-size: .82rem;
  }
  .front-matter-fields, .front-matter-map { display: grid; gap: .3rem; margin: .6rem 0 .2rem; }
  .front-matter-map { margin: 0; padding-inline-start: .8rem; border-inline-start: 2px solid var(--cloudless-color-border); }
  .front-matter-field { display: grid; grid-template-columns: minmax(6rem, max-content) 1fr; gap: .8rem; }
  .front-matter-key { color: var(--cloudless-color-text-muted); font-family: var(--cloudless-font-mono); font-size: .85rem; }
  .front-matter-value { margin: 0; overflow-wrap: anywhere; }
  .front-matter-list { margin: 0; padding-inline-start: 1.1rem; }
  .front-matter-warning p { margin-block: .5rem; }
  .front-matter-warning > p:first-child { color: var(--cloudless-color-danger); }

  .reader-empty { color: var(--cloudless-color-text-muted); }
  .reader-failure .error-message { margin-block: 0 .4rem; font-size: 1rem; }
`;
