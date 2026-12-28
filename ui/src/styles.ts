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
  /* The Files panel fills its body, so the tree below is the part that scrolls. */
  .files { padding: .5rem; gap: .5rem; height: 100%; min-height: 0; box-sizing: border-box; }
  .files p { margin: 0; overflow-wrap: anywhere; }
  .files-status:empty { display: none; }
  .files-diagnostics { margin: 0; padding-left: 1rem; }
  .tree-view { display: flex; flex: 1 1 auto; flex-direction: column; gap: .5rem; min-width: 0; min-height: 0; }
  .tree-filter { width: 100%; box-sizing: border-box; }
  /* Only the rows in view are drawn (tree-view.ts), so every row has the same height. */
  .tree {
    --tree-row-height: 1.75rem;
    display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; min-height: 10rem; overflow-y: auto;
  }
  .tree > * { flex: none; }
  .tree-row {
    --tree-level: 0;
    display: flex; align-items: center; gap: .3rem; width: 100%; min-width: 0;
    height: var(--tree-row-height); box-sizing: border-box;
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
  .folder-form > button, .folder-sync > button, .unmap-controls > button { align-self: flex-start; }
  .cloudless-stack > .mapped-path { margin: 0; }
  .folder-sync { min-width: 0; font-variant-numeric: tabular-nums; }
  .folder-sync p { margin: 0; overflow-wrap: anywhere; }
  .folder-sync strong + p { margin-top: .3rem; }
  .folder-sync progress { width: 100%; height: .65rem; accent-color: var(--cloudless-color-accent); }
  .folder-sync summary { cursor: pointer; color: var(--cloudless-color-accent); }
  .folder-sync details > :not(summary) { margin-block: .6rem 0; }
  .folder-sync details .mapped-path { font-size: .875rem; }
  .folder-sync ul { padding-inline-start: 1.25rem; overflow-wrap: anywhere; }
  .folder-sync details details { margin: .5rem 0 0 .75rem; }
  .folder-sync details details ul { max-height: 16rem; overflow: auto; }
  .folder-sync [hidden], .cloudless-section[hidden] { display: none; }
  .folder-form label { display: flex; flex-direction: column; gap: .25rem; flex: 1 1 20rem; }
  .folder-form .cloudless-inline { align-items: flex-end; }
  .folder-path { font-family: var(--cloudless-font-mono); }
  /* Icon-only actions (icons.ts), the same in the Files panel and the reader toolbar. No border or
     background on hover: the icon turns bolder and takes the accent colour. */
  .icon-action {
    display: inline-grid; flex: none; place-items: center; width: 1.75rem; height: 1.75rem; padding: 0;
    border: 0; border-radius: var(--cloudless-radius-control); background: transparent;
    color: var(--cloudless-color-text-muted); font: inherit; cursor: pointer;
  }
  .icon-action .icon { stroke-width: 2; }
  .icon-action:hover:not(:disabled),
  .icon-action:focus-visible { color: var(--cloudless-color-accent); }
  .icon-action:hover:not(:disabled) .icon,
  .icon-action:focus-visible .icon { stroke-width: 3; }
  .icon-action:focus-visible { outline: 2px solid var(--cloudless-color-focus); outline-offset: -2px; }
  .icon-action:disabled { opacity: .45; cursor: default; }
  .error { color: var(--cloudless-color-danger); font-family: var(--cloudless-font-mono); }
`;
