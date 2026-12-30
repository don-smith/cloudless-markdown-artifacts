// Generated from ui-contract.json by cloudless-contract-types. Do not edit.

export type Diagnostic = {
  readonly "code": string;
  readonly "message"?: string;
};

export type EntryKind = "folder" | "markdown" | "html" | "text" | "image";

export type FolderPath = string;

export type FolderTree = {
  readonly "exceptions": readonly RelativePath[];
  readonly "expandedByDefault": boolean;
  readonly "rootId": RootId;
};

export type HeadingId = string;

export type PanelLayout = {
  readonly [key: string]: PanelLayoutEntry;
};

export type PanelLayoutEntry = {
  readonly "collapsed": boolean;
  readonly "width": number;
};

export type RelativePath = string;

export type Revision = number;

export type Root = {
  readonly "path": FolderPath;
  readonly "rootId": RootId;
};

export type RootId = string;

export type ScopeId = string;

export type StoryView = string;

export type SyncProgress = {
  readonly "conflicts": number;
  readonly "failed": number;
  readonly "ignored": number;
  readonly "largeDocuments": number;
  readonly "largeImages": number;
  readonly "protectedRule"?: string;
  readonly "remaining": number;
  readonly "skipped": number;
  readonly "synced": number;
  readonly "unavailable": number;
};

export type SyncStatus = {
  readonly "active": boolean;
  readonly "message": string;
  readonly "progress"?: SyncProgress;
  readonly "recovery": string;
  readonly "scopeId": ScopeId | null;
};

export type TreeEntry = {
  readonly "depth": number;
  readonly "kind": EntryKind;
  readonly "name": string;
};

export type UiState = {
  readonly "collapsedHeadings"?: {
    readonly [key: string]: readonly HeadingId[];
  };
  readonly "folderTree"?: FolderTree;
  readonly "frontMatterOpen"?: boolean;
  readonly "layout"?: PanelLayout;
};

export type PackageContract = {
  readonly requests: {
    readonly "markdown-artifacts.asset.read": { readonly request: {
        readonly "path": RelativePath;
      }; readonly response: {
        readonly "dataUrl": string;
        readonly "size": number;
      } };
    readonly "markdown-artifacts.document.read": { readonly request: {
        readonly "offset": number;
        readonly "path": RelativePath;
      }; readonly response: {
        readonly "mtime": number;
        readonly "nextOffset": number | null;
        readonly "size": number;
        readonly "text": string;
      } };
    readonly "markdown-artifacts.root.clear": { readonly request: Record<string, never>; readonly response: Record<string, never> };
    readonly "markdown-artifacts.root.get": { readonly request: Record<string, never>; readonly response: {
        readonly "pickerAvailable": boolean;
        readonly "privateSync"?: SyncStatus;
        readonly "root": Root | null;
      } };
    readonly "markdown-artifacts.root.set": { readonly request: {
        readonly "path": FolderPath;
      }; readonly response: {
        readonly "root": Root;
      } };
    readonly "markdown-artifacts.story.close": { readonly request: {
        readonly "view": StoryView;
      }; readonly response: Record<string, never> };
    readonly "markdown-artifacts.story.open": { readonly request: {
        readonly "path": RelativePath;
      }; readonly response: {
        readonly "url": string;
        readonly "view": StoryView;
      } };
    readonly "markdown-artifacts.sync.connect": { readonly request: {
        readonly "rootId": RootId;
        readonly "scopeId": ScopeId | null;
      }; readonly response: SyncStatus };
    readonly "markdown-artifacts.sync.disconnect": { readonly request: {
        readonly "rootId": RootId;
      }; readonly response: SyncStatus };
    readonly "markdown-artifacts.sync.discover": { readonly request: {
        readonly "after"?: ScopeId;
      }; readonly response: {
        readonly "next": ScopeId | null;
        readonly "scopes": readonly ScopeId[];
      } };
    readonly "markdown-artifacts.sync.ignored": { readonly request: {
        readonly "after"?: string;
        readonly "group"?: "rules" | "unsupported" | "links";
        readonly "rootId": RootId;
      }; readonly response: {
        readonly "links": number;
        readonly "more": boolean;
        readonly "partial": boolean;
        readonly "paths": readonly string[];
        readonly "rules": number;
        readonly "unsupported": number;
      } };
    readonly "markdown-artifacts.sync.status": { readonly request: {
        readonly "rootId": RootId;
      }; readonly response: SyncStatus };
    readonly "markdown-artifacts.tree.snapshot": { readonly request: {
        readonly "cursor"?: string;
        readonly "revision"?: Revision;
      }; readonly response: {
        readonly "diagnostics": readonly Diagnostic[];
        readonly "entries": readonly TreeEntry[];
        readonly "nextCursor": string | null;
        readonly "revision": Revision;
        readonly "truncated": boolean;
      } };
    readonly "markdown-artifacts.ui_state.get": { readonly request: Record<string, never>; readonly response: {
        readonly "state": UiState | null;
      } };
    readonly "markdown-artifacts.ui_state.put": { readonly request: {
        readonly "state": UiState;
      }; readonly response: Record<string, never> };
  };
  readonly subscriptions: {
    readonly "markdown-artifacts.changed": { readonly request: Record<string, never>; readonly event: {
        readonly "changedPaths": readonly RelativePath[];
        readonly "revision": Revision;
        readonly "truncated": boolean;
      } };
    readonly "markdown-artifacts.picker.choose": { readonly request: Record<string, never>; readonly event: {
        readonly "path": FolderPath;
      } | {
        readonly "cancelled": true;
      } };
  };
};
