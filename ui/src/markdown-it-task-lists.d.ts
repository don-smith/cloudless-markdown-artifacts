// Adapted from mdhere@790e6b0:src/markdown-it-task-lists.d.ts
declare module 'markdown-it-task-lists' {
  import type MarkdownIt from 'markdown-it';

  interface TaskListOptions {
    enabled?: boolean;
    label?: boolean;
    labelAfter?: boolean;
  }

  function taskLists(parser: MarkdownIt, options?: TaskListOptions): void;
  export default taskLists;
}
