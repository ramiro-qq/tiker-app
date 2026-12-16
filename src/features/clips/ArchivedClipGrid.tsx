import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FoldVertical, UnfoldVertical, Pencil, FolderInput, Trash2 } from 'lucide-react';
import type { ClipTask } from '../../services/clipTasks';
import './ArchivedClipGrid.css';

type Props = {
  groups: {path: string; items: ClipTask[]}[];
  filtering: boolean;
  children?: ReactNode;
  tagAppearance: (tag: string) => CSSProperties;
  onOpen: (task: ClipTask, mode: 'view' | 'edit' | 'move') => void;
  onDelete: (task: ClipTask) => void;
  onDeleteCategory: (path: string) => void;
};

const dateFormat = new Intl.DateTimeFormat('zh-CN', {month:'2-digit', day:'2-digit'});
type Branch = { name: string; path: string; count: number; items: ClipTask[]; children: Branch[]; direct?: boolean };

function buildTree(groups: Props['groups']) {
  const roots: Branch[] = [];
  const nodes = new Map<string, Branch>();
  for (const group of groups) {
    let siblings = roots;
    let path = '';
    for (const name of group.path.split(' / ')) {
      path = path ? `${path} / ${name}` : name;
      let node = nodes.get(path);
      if (!node) {
        node = {name, path, count: 0, items: [], children: []};
        nodes.set(path, node);
        siblings.push(node);
      }
      node.count += group.items.length;
      if (path === group.path) node.items = group.items;
      siblings = node.children;
    }
  }
  // 混合目录的直接收藏独立成叶子，不写入新分类。
  for (const node of nodes.values()) {
    if (node.children.length && node.items.length) {
      node.children.unshift({...node, name: '本级收藏', direct: true, count: node.items.length, children: []});
      node.items = [];
    }
  }
  return roots;
}

export default function ArchivedClipGrid({ groups, filtering, children, tagAppearance, onOpen, onDelete, onDeleteCategory }: Props) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const roots = useMemo(() => filtering ? [] : buildTree(groups), [filtering, groups]);
  const allCollapsed = roots.every(node => collapsed.includes(node.path));
  const results = filtering ? groups.flatMap(group => group.items) : [];

  function grid(items: ClipTask[]) {
    return <div className="clip-grid">
      {items.map(task => {
        const host = task.url.replace(/^https?:\/\/(www\.)?/i, '').split(/[/?#]/, 1)[0];
        return <article className="clip-card" key={task.id}>
          <button type="button" className="clip-card-open" onClick={() => onOpen(task,'view')} title={task.title}>
            <span className="clip-origin"><b>{host[0]?.toUpperCase()}</b><span>{host}</span></span>
            <strong>{task.title}</strong>
            <span className="clip-meta">
              {task.tags.slice(0,2).map(tag => <span key={tag} className="clips-tag" style={tagAppearance(tag)}>{tag}</span>)}
              <time>{dateFormat.format(task.createdAt)}</time>
            </span>
            {filtering && <span className="clip-path">{task.category}</span>}
          </button>
          <div className="clip-tools">
            <button type="button" className="clips-icon" title="编辑" aria-label={`编辑 ${task.title}`} onClick={() => onOpen(task,'edit')}><Pencil size={14}/></button>
            <button type="button" className="clips-icon" title="移动至" aria-label={`移动至 ${task.title}`} onClick={() => onOpen(task,'move')}><FolderInput size={14}/></button>
            <button type="button" className="clips-icon" title="删除" aria-label={`删除 ${task.title}`} onClick={() => onDelete(task)}><Trash2 size={14}/></button>
          </div>
        </article>;
      })}
    </div>;
  }

  function branch(node: Branch, depth = 0): ReactNode {
    const {path, direct, name, count, items} = node;
    const key = direct ? `direct:${path}` : path;
    const expanded = !collapsed.includes(key);
    const indent = Math.min(depth, 6) * 20;
    return <section key={key}>
      <div className="clip-bar" style={{marginLeft: indent}}>
        <button type="button" aria-expanded={expanded} title={path} onClick={() => setCollapsed(expanded ? [...collapsed,key] : collapsed.filter(value => value !== key))}>
          {expanded ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}<strong>{name}</strong>{count} 篇
        </button>
        {!direct && <button type="button" className="clips-icon clip-remove" aria-label={`删除目录 ${path}`} title="删除目录" onClick={() => onDeleteCategory(path)}><Trash2 size={14}/></button>}
      </div>
      {expanded && (items.length ? <div style={{marginLeft: indent}}>{grid(items)}</div> : node.children.map(child => branch(child, depth + 1)))}
    </section>;
  }

  return <div className="clip-browser">
    <div className="clip-bar">
      {filtering ? <><strong>匹配收藏</strong><span>{results.length} 篇</span></> : groups.length > 0 && <>
        <span>收藏分组</span><div className="clips-grow"/>
        <button type="button" onClick={() => setCollapsed(allCollapsed ? [] : roots.map(node => node.path))}>{allCollapsed ? <UnfoldVertical size={14}/> : <FoldVertical size={14}/>}{allCollapsed ? '全部展开' : '全部收起'}</button>
      </>}
    </div>
    <div className="clip-scroll">
      {filtering ? results.length > 0 && grid(results) : roots.map(node => branch(node))}
      {children}
    </div>
  </div>;
}
