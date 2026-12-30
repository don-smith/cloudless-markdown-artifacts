/**
 * Which folders of the Files tree are expanded: a default for every folder, and the folders that
 * differ from it.
 *
 * Every folder starts collapsed. Expand all and Collapse all set the default and clear the
 * exceptions, so a folder that appears later follows the last such choice.
 */
export class FolderExpansion {
  private expandedByDefault = false;
  /** Paths of the folders that differ from the default. */
  private readonly exceptions = new Set<string>();

  isExpanded(path: string): boolean {
    return this.exceptions.has(path) !== this.expandedByDefault;
  }

  /** Expands the folder if it is collapsed, and collapses it if it is expanded. */
  toggle(path: string): void {
    if (!this.exceptions.delete(path)) this.exceptions.add(path);
  }

  expandAll(): void {
    this.setAll(true);
  }

  collapseAll(): void {
    this.setAll(false);
  }

  private setAll(expanded: boolean): void {
    this.expandedByDefault = expanded;
    this.exceptions.clear();
  }
}
