/** The story view: its frame fills the reader's place below the toolbar. */
export const STORY_STYLES = `
  .story-body {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
  }
  .story-frame {
    flex: 1 1 auto;
    inline-size: 100%;
    min-block-size: 0;
    border: 0;
    background: var(--cloudless-color-background);
  }
  .story-failure { padding: 1rem; }
  .story-failure p { margin: 0 0 .4rem; }
`;
