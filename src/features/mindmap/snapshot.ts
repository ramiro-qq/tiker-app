export type MapNode = {
  data: { text: string; uid?: string; expand?: boolean }
  children: MapNode[]
}

const prefix = 'mindmap:';
export function mapTitle(name: string) {
  return (name.trim().replace(/\.mindmap$/i, '').trim() || '未命名导图') + '.mindmap';
}

export function createMap(name: string) {
  const title = mapTitle(name).slice(0, -8);
  return encodeMap({ data: { text: title === '未命名导图' ? '中心主题' : title, uid: crypto.randomUUID() }, children: [] });
}

export const layouts = {
  mindMap: '左右发散', logicalStructure: '向右', logicalStructureLeft: '向左',
  organizationStructure: '组织架构', catalogOrganization: '目录', timeline: '时间轴',
};
export type Layout = keyof typeof layouts;

export function encodeMap(root: MapNode, layout: Layout = 'mindMap') {
  return prefix + JSON.stringify({ version: 1, root, layout }, (key, value) => key === 'isActive' ? undefined : value);
}

export function readSnapshot(content: string): { root: MapNode; layout: Layout } {
  if (!content.startsWith(prefix)) throw new Error('不是思维导图');
  const { version, root, layout } = JSON.parse(content.slice(prefix.length));
  function valid(node: MapNode): boolean {
    return typeof node?.data?.text === 'string' && Array.isArray(node.children) && node.children.every(valid);
  }
  if (version !== 1 || !valid(root)) throw new Error('不支持的思维导图格式');
  return { root, layout: Object.keys(layouts).includes(layout) ? layout : 'mindMap' };
}

export function readMap(content: string) {
  return readSnapshot(content).root;
}

export function mindmapText(content: string) {
  const texts: string[] = [];
  function collect(node: MapNode) {
    texts.push(node.data.text);
    node.children.forEach(collect);
  }
  try { collect(readMap(content)); } catch { return ''; }
  return texts.join('\n');
}
