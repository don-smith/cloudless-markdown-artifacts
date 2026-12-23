// Generated from ui-contract.json by cloudless-contract-types. Do not edit.

export type Diagnostic = {
  readonly "code": string;
  readonly "message"?: string;
};

export type EntryKind = "folder" | "markdown" | "html" | "text" | "image";

export type FolderPath = string;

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

export type StoryView = string;

export type TreeEntry = {
  readonly "depth": number;
  readonly "kind": EntryKind;
  readonly "name": string;
};

export type UiState = {
  readonly "collapsedHeadings"?: {
    readonly [key: string]: readonly HeadingId[];
  };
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
