/** This Package's own CSS, adopted into the mount's shadow root and removed on unmount. */
export const PACKAGE_STYLES = `
  /* The Frame host has min-height, not a definite height; size this Package to its viewport. */
  :host {
    display: block;
    height: 100vh;
    height: 100dvh;
    color: var(--cloudless-color-text);
    background: var(--cloudless-color-background);
    font-family: var(--cloudless-font-body);
  }
  .visually-hidden {
    position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
    clip: rect(0 0 0 0); white-space: nowrap; border: 0;
  }
  .files { padding: .5rem; gap: .5rem; }
  .files p { margin: 0; overflow-wrap: anywhere; }
  .files-status:empty { display: none; }
  .files-diagnostics { margin: 0; padding-left: 1rem; }
  .files-action { padding: .15rem .45rem; font-size: .8rem; }
  .tree-view { display: flex; flex-direction: column; gap: .5rem; min-width: 0; }
  .tree-filter { width: 100%; box-sizing: border-box; }
  .tree { display: flex; flex-direction: column; min-width: 0; }
  .tree-row {
    --tree-level: 0;
    display: flex; align-items: baseline; gap: .3rem; width: 100%; min-width: 0;
    padding: .2rem .45rem .2rem calc(.45rem + var(--tree-level) * 1.15rem);
    border: 0; border-radius: var(--cloudless-radius-control); background: transparent;
    color: var(--cloudless-color-text); font: inherit; text-align: left; cursor: pointer;
  }
  .tree-row:hover { background: var(--cloudless-color-panel); }
  .tree-row:focus-visible { outline: 2px solid var(--cloudless-color-focus); outline-offset: -2px; }
  .tree-row.selected {
    background: color-mix(in srgb, var(--cloudless-color-accent) 18%, transparent);
    color: var(--cloudless-color-text);
  }
  .tree-folder-row { font-weight: 600; }
  .tree-chevron { flex: none; width: .8rem; color: var(--cloudless-color-text-muted); }
  .tree-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tree-document-row[data-document-kind="text"] .tree-name,
  .tree-document-row[data-document-kind="image"] .tree-name { color: var(--cloudless-color-text-muted); }
  .tree-empty { margin: 0; }
  .reader { padding: 1rem; }
  .reader > h1, .reader > p { margin: 0; }
  .reader > button { align-self: flex-start; }
  .document-path, .mapped-path { font-family: var(--cloudless-font-mono); overflow-wrap: anywhere; }
  .folder-form > button { align-self: flex-start; }
  .folder-form label { display: flex; flex-direction: column; gap: .25rem; flex: 1 1 20rem; }
  .folder-form .cloudless-inline { align-items: flex-end; }
  .folder-path { font-family: var(--cloudless-font-mono); }
  .error { color: var(--cloudless-color-danger); font-family: var(--cloudless-font-mono); }
`;
