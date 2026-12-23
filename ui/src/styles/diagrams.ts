/**
 * Mermaid diagrams, restyled with Cloudless tokens in place of the `<style>` element Mermaid
 * generates, which `diagrams.ts` removes. Colours are tokens, so a theme switch restyles diagrams
 * without a re-render. Colour declarations are `!important` so they win over any colour Mermaid
 * left in an inline declaration, which `diagrams.ts` moves into CSSOM.
 */
export const DIAGRAM_STYLES = `
  .mermaid-diagram {
    --diagram-text: var(--cloudless-color-text);
    --diagram-muted: var(--cloudless-color-text-muted);
    --diagram-line: var(--cloudless-color-text-muted);
    --diagram-border: var(--cloudless-color-border);
    --diagram-surface: var(--cloudless-color-panel);
    --diagram-background: var(--cloudless-color-background);
    --diagram-accent: var(--cloudless-color-accent);
    margin: 0;
    padding: 1rem;
    overflow-x: auto;
    border: 1px solid var(--cloudless-color-border);
    border-radius: var(--cloudless-radius-panel);
    background: var(--diagram-background);
    color: var(--diagram-text);
  }
  .mermaid-diagram svg {
    display: block;
    margin-inline: auto;
    height: auto;
    font-family: var(--cloudless-font-body);
    font-size: 16px;
  }
  .mermaid-diagram svg text,
  .mermaid-diagram svg tspan { fill: var(--diagram-text) !important; stroke: none !important; }
  /* Layout rules from Mermaid's own sheet, which is removed. */
  .mermaid-diagram svg.flowchart .node .label text,
  .mermaid-diagram .classTitleText,
  .mermaid-diagram .flowchartTitleText,
  .mermaid-diagram .titleText { text-anchor: middle; }
  .mermaid-diagram .node .label,
  .mermaid-diagram .edgeLabel { text-align: center; }
  .mermaid-diagram .classTitleText,
  .mermaid-diagram .flowchartTitleText,
  .mermaid-diagram .titleText { font-size: 18px; }
  .mermaid-diagram .edgeTerminals { font-size: 11px; }
  .mermaid-diagram .title { font-weight: bolder; }

  /* Nodes and clusters: flowchart and class diagrams. */
  .mermaid-diagram .node rect,
  .mermaid-diagram .node circle,
  .mermaid-diagram .node ellipse,
  .mermaid-diagram .node polygon,
  .mermaid-diagram .node path,
  .mermaid-diagram .basic.label-container {
    fill: var(--diagram-surface) !important;
    stroke: var(--diagram-line) !important;
    stroke-width: 1px;
  }
  .mermaid-diagram .cluster rect {
    fill: var(--diagram-background) !important;
    stroke: var(--diagram-border) !important;
    stroke-width: 1px;
  }
  .mermaid-diagram .divider path,
  .mermaid-diagram .divider line { stroke: var(--diagram-line) !important; }

  /* Edges. */
  .mermaid-diagram .edgePath .path,
  .mermaid-diagram .flowchart-link,
  .mermaid-diagram .relation,
  .mermaid-diagram path.relation,
  .mermaid-diagram .edge-pattern-solid,
  .mermaid-diagram .edge-pattern-dashed,
  .mermaid-diagram .edge-pattern-dotted {
    fill: none !important;
    stroke: var(--diagram-line) !important;
    stroke-width: 1.5px;
  }
  .mermaid-diagram .edge-pattern-dashed { stroke-dasharray: 3; }
  .mermaid-diagram .edge-pattern-dotted { stroke-dasharray: 2; }
  .mermaid-diagram marker path,
  .mermaid-diagram marker circle,
  .mermaid-diagram .arrowheadPath,
  .mermaid-diagram .arrowMarkerPath {
    fill: var(--diagram-line) !important;
    stroke: var(--diagram-line) !important;
  }
  .mermaid-diagram marker.extension path,
  .mermaid-diagram marker.aggregation path,
  .mermaid-diagram marker[id$="-extensionStart"] path,
  .mermaid-diagram marker[id$="-extensionEnd"] path,
  .mermaid-diagram marker[id$="-aggregationStart"] path,
  .mermaid-diagram marker[id$="-aggregationEnd"] path { fill: var(--diagram-background) !important; }
  .mermaid-diagram .edgeLabel rect,
  .mermaid-diagram .labelBkg,
  .mermaid-diagram .edgeLabel .background {
    fill: var(--diagram-background) !important;
    stroke: none !important;
    opacity: 1;
  }

  /* Sequence diagrams. */
  .mermaid-diagram rect.actor,
  .mermaid-diagram .actor-box,
  .mermaid-diagram .labelBox {
    fill: var(--diagram-surface) !important;
    stroke: var(--diagram-line) !important;
  }
  .mermaid-diagram .actor-line,
  .mermaid-diagram line.actor-line { stroke: var(--diagram-border) !important; }
  .mermaid-diagram .messageLine0,
  .mermaid-diagram .messageLine1,
  .mermaid-diagram .loopLine {
    fill: none !important;
    stroke: var(--diagram-line) !important;
    stroke-width: 1.5px;
  }
  .mermaid-diagram .messageLine1 { stroke-dasharray: 2, 2; }
  .mermaid-diagram .loopLine { stroke-dasharray: 2, 2; }
  .mermaid-diagram #arrowhead path,
  .mermaid-diagram #crosshead path,
  .mermaid-diagram #filled-head path,
  .mermaid-diagram #sequencenumber {
    fill: var(--diagram-line) !important;
    stroke: var(--diagram-line) !important;
  }
  .mermaid-diagram .note {
    fill: var(--diagram-surface) !important;
    stroke: var(--diagram-accent) !important;
  }
  .mermaid-diagram .activation0,
  .mermaid-diagram .activation1,
  .mermaid-diagram .activation2 {
    fill: var(--diagram-surface) !important;
    stroke: var(--diagram-line) !important;
  }

  .mermaid-error {
    margin: .25rem 0 0;
    color: var(--cloudless-color-danger);
    font-family: var(--cloudless-font-mono);
  }
`;
