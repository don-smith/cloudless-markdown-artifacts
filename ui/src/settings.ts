import {
  adoptPackageStyles,
  installPackageUiKit,
  type PackageMountContext,
  type PackageUnmount,
} from "@cloudless/package-ui-sdk";

import { PACKAGE_STYLES } from "./styles";

/**
 * Mounts the settings view, which the Shell shows in the Package's Configuration tab.
 *
 * Mapping a folder is not available yet, so it states that no folder is mapped.
 */
export function mountSettings(context: PackageMountContext): PackageUnmount {
  const cleanupKit = installPackageUiKit(context.root);
  const cleanupStyles = adoptPackageStyles(context.root, PACKAGE_STYLES);

  const page = document.createElement("main");
  page.className = "cloudless-page cloudless-page--readable";
  const header = document.createElement("header");
  header.className = "cloudless-page-header";
  const title = document.createElement("h1");
  title.className = "cloudless-page-title";
  title.textContent = "Folder";
  const subtitle = document.createElement("p");
  subtitle.className = "cloudless-page-subtitle";
  subtitle.textContent = "The folder on this computer that Markdown Artifacts reads. It never changes the folder.";
  header.append(title, subtitle);
  const status = document.createElement("p");
  status.className = "cloudless-notice";
  status.textContent = "No folder mapped. Choosing a folder is not available in this version yet.";
  page.append(header, status);
  context.root.append(page);

  let unmounted = false;
  return () => {
    if (unmounted) return;
    unmounted = true;
    page.remove();
    cleanupStyles();
    cleanupKit();
  };
}
