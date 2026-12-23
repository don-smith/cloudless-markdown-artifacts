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
  .files { padding: .75rem; }
  .files p { margin: 0; overflow-wrap: anywhere; }
  .reader { padding: 1rem; }
  .reader h1, .reader p { margin: 0; }
  .reader button { align-self: flex-start; }
  .error { color: var(--cloudless-color-danger); font-family: var(--cloudless-font-mono); }
`;
