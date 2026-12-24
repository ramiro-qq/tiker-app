declare module 'simple-mind-map' {
  type Tree = import('./snapshot').MapNode;
  type NodeRef = { isRoot: boolean; getData(key: 'text'): string };
  type Layout = import('./snapshot').Layout;
  export default class MindMap {
    getLayout(): Layout;
    setLayout(layout: Layout): void;
    on(event: 'layout_change', handler: (layout: Layout) => void): void;
    constructor(options: {
      el: HTMLElement; data: Tree; layout: Layout; themeConfig: object;
      hoverRectColor: string; openRealtimeRenderOnNodeTextEdit: boolean;
      defaultInsertSecondLevelNodeText: string; addHistoryTime: number;
      customCheckEnableShortcut: (event: KeyboardEvent) => boolean;
      enableShortcutOnlyWhenMouseInSvg: boolean;
    });
    renderer: {
      root: NodeRef; activeNodeList: NodeRef[];
      activeMultiNode(nodes: NodeRef[]): void;
      textEdit: { showTextEdit: boolean; textEditNode?: HTMLElement; hideEditTextBox(): void };
    };
    view: { translateXY(x: number, y: number): void; fit(): void; enlarge(): void; narrow(): void };
    on(event: 'node_tree_render_end' | 'node_active' | 'data_change', handler: () => void): void;
    on(event: 'back_forward', handler: (index: number, count: number) => void): void;
    on(event: 'scale', handler: (scale: number) => void): void;
    getData(): Tree;
    setThemeConfig(config: object): void;
    execCommand(name: 'SET_NODE_TEXT', node: NodeRef, text: string): void;
    execCommand(name: string): void;
    resize(): void;
    destroy(): void;
  }
}
