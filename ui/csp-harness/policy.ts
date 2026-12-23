/**
 * The Package UI Frame's document policy, copied exactly from Cloudless
 * `apps/cloudless-desktop/src-tauri/src/package_protocol.rs` (`FRAME_DOCUMENT_CSP`, line 51).
 * Keep it byte-identical to that constant when Cloudless changes it.
 */
export const FRAME_DOCUMENT_CSP =
  "default-src 'none'; script-src cloudless-package: 'wasm-unsafe-eval'; style-src cloudless-package:; img-src cloudless-package: data:; font-src cloudless-package:; media-src cloudless-package:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/**
 * The same policy for the harness page. The harness is served over `http:`, not the Shell's
 * `cloudless-package:` scheme, so that scheme source becomes `'self'`: the page may load only
 * its own scripts and stylesheets, as a Package frame may load only Package-declared resources.
 * Every other directive is unchanged.
 */
export const HARNESS_CSP = FRAME_DOCUMENT_CSP.replaceAll("cloudless-package:", "'self'");
