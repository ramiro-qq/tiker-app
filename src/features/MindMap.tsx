import { useLayoutEffect, useRef, useState } from 'react';
import { X, SmilePlus, CornerDownRight, ListPlus, Network, Hand, Minus, Plus, Redo2, Trash2, Undo2 } from 'lucide-react';
import Engine from 'simple-mind-map';
import type { LibraryNode } from './library/model';
import { encodeMap, layouts, readSnapshot, type Layout } from './mindmap/snapshot';
import './MindMap.css';

const previews: Record<Layout, [number, number, string, string]> = {
  logicalStructure: [17, 30, 'M27 30H72M48 30V15Q48 9 54 9H72M48 30V45Q48 51 54 51H72', 'M75 9h12M75 30h12M75 51h12'],
  logicalStructureLeft: [79, 30, 'M69 30H24M48 30V15Q48 9 42 9H24M48 30V45Q48 51 42 51H24', 'M9 9h12M9 30h12M9 51h12'],
  organizationStructure: [48, 10, 'M48 15V49M13 49V34Q13 29 18 29H78Q83 29 83 34V49', 'M7 50h12M42 50h12M77 50h12'],
  mindMap: [48, 30, 'M15 30H81M15 9H24Q29 9 29 14V46Q29 51 24 51H15M81 9H72Q67 9 67 14V46Q67 51 72 51H81', 'M5 9h10M5 30h10M5 51h10M81 9h10M81 30h10M81 51h10'],
  catalogOrganization: [30, 9, 'M30 14V46Q30 52 36 52H56M30 18Q30 24 36 24H56M30 32Q30 38 36 38H56', 'M58 24h15M58 38h15M58 52h15'],
  timeline: [15, 30, 'M25 30H90M38 30V12M59 30V48M80 30V12', 'M32 10h12M53 50h12M74 10h12'],
};

function LayoutPreview({ id }: { id: Layout }) {
  const [x, y, lines, leaves] = previews[id];
  return <svg viewBox="0 0 96 60" aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8">
    <path d={lines}/><path d={leaves} strokeWidth="5" opacity=".32"/>
    <rect x={x-10} y={y-5} width="20" height="10" rx="5" fill="var(--ink-4)"/>
  </svg>;
}

function theme(el: HTMLElement) {
  const style = getComputedStyle(el);
  const color = (key: string) => style.getPropertyValue('--' + key).trim();
  const common = { fontFamily: style.fontFamily, borderWidth: 0, borderRadius: 7 };
  return {
    backgroundColor: color('surface'), lineColor: color('ink-4'), lineStyle: 'curve', lineWidth: 1.5,
    root: { ...common, fillColor: color('accent'), color: color('surface'), fontSize: 17,
      fontWeight: 'bold', borderRadius: 9, paddingX: 38, paddingY: 18 },
    second: { ...common, fillColor: color('mm-branch'), color: color('ink-strong'), fontSize: 17,
      paddingX: 27, paddingY: 12, marginX: 52, marginY: 22 },
    node: { ...common, fillColor: 'transparent', color: color('ink'), fontSize: 16,
      paddingX: 8, paddingY: 6, marginX: 32, marginY: 10 },
  };
}

type Props = {
  file: LibraryNode; folderName: string; saveKey: string;
  onChange: (content: string) => boolean; onPersist: () => Promise<void>; onRename: () => void; onExit: () => void;
};

const emojiGroups = [
  ['表情', '😀开心 😂笑哭 🥰喜欢 😍爱 🤔思考 😎酷 🥳庆祝 😭哭 😮惊讶 😅汗 😴困 😡生气'],
  ['手势', '👍赞 👎踩 👏鼓掌 🙌欢呼 🤝合作 🙏感谢 👌好 ✌️胜利 💪加油 👀关注 👇下 👉右'],
  ['标记', '✅完成 ❌错误 ⚠️警告 ❓问题 ❗重要 ⭐星标 🔥热门 ❤️爱心 🟢绿 🟡黄 🔴红 🚩旗帜'],
  ['工作', '💡想法 🎯目标 🚀启动 📌固定 📝笔记 📅日历 ⏰时间 🔍搜索 📚学习 📊数据 🛠️工具 🎉庆祝'],
].map(([title, items]) => ({ title, items: items.split(' ').map(item => {
  const icon = item.slice(0, item.search(/[一-龥]/));
  return { icon, name: item.slice(icon.length) };
}) }));

function savedAt(time: number) {
  return '保存时间：' + new Date(time).toLocaleString('zh-CN', { hour12: false });
}

export default function MindMap({ file, folderName, saveKey, onChange, onPersist, onRename, onExit }: Props) {
  const [pan, setPan] = useState(false);
  const [popup, setPopup] = useState<'layout' | 'emoji' | null>(null);
  const [query, setQuery] = useState('');
  const emojiTrigger = useRef<HTMLButtonElement>(null);
  const caret = useRef<Range | null>(null);
  const showLayouts = popup === 'layout';
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!popup) return;
    const button = popup === 'emoji' ? emojiTrigger : trigger;
    panel.current?.querySelector('input')?.focus();
    panel.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus();
    function dismiss(e: Event) {
      if (e.target instanceof Node && !panel.current?.contains(e.target) && !button.current?.contains(e.target)) setPopup(null);
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
    };
  }, [popup]);
  const canvas = useRef<HTMLDivElement>(null);
  const engine = useRef<Engine | null>(null);
  const save = useRef<() => void>(() => {});
  const [selection, setSelection] = useState<'root' | 'branch' | 'none'>('none');
  const [history, setHistory] = useState({ undo: false, redo: false });
  const [scale, setScale] = useState(100);
  const [layout, setLayout] = useState<Layout>('mindMap');
  const [status, setStatus] = useState(() => savedAt(file.updatedAt));
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    const el = canvas.current!;
    let map: Engine;
    try {
      const { root, layout } = readSnapshot(file.content);
      setLayout(layout);
      map = new Engine({
        el, data: root, layout, themeConfig: theme(el),
        hoverRectColor: 'transparent', openRealtimeRenderOnNodeTextEdit: true,
        defaultInsertSecondLevelNodeText: '分支主题', addHistoryTime: 0,
        enableShortcutOnlyWhenMouseInSvg: false,
        customCheckEnableShortcut: e => !e.isComposing && e.target instanceof Element &&
          (e.target.classList.contains('smm-node-edit-wrap') || e.target === el ||
            (e.target === document.body && el.matches(':hover'))),
      });
    } catch {
      setFailed(true);
      return;
    }
    engine.current = map;
    // 编辑层挂在 body 下，按节点实际中心对齐，避免系统字体行高和缩放造成偏移。
    function centerEditor() {
      const editor = map.renderer.textEdit.textEditNode;
      if (!editor || editor !== document.activeElement) return;
      const shape = el.querySelector('.smm-node.active .smm-node-shape');
      if (!shape) return;
      const node = shape.getBoundingClientRect();
      editor.style.translate = 'none';
      const box = editor.getBoundingClientRect();
      editor.style.translate = `0 ${node.top - box.top + (node.height - box.height) / 2}px`;
    }
    document.addEventListener('focusin', centerEditor);
    map.on('node_tree_render_end', centerEditor);
    let initialized = false;
    let last = encodeMap(map.getData(), map.getLayout());
    let version = 0;
    let timer: number | undefined;
    const persist = async (revision: number) => {
      try {
        await onPersist();
        if (revision === version) setStatus(savedAt(Date.now()));
      } catch {
        if (revision === version) setStatus('保存失败');
      }
    };
    function update(immediate = false) {
      const value = encodeMap(map.getData(), map.getLayout());
      if (!immediate && last === value) return;
      clearTimeout(timer);
      timer = undefined;
      version++;
      if (last !== value && !onChange(value)) {
        setStatus('保存失败');
        return;
      }
      last = value;
      setStatus('保存中…');
      if (immediate) void persist(version);
      else timer = window.setTimeout(() => { timer = undefined; void persist(version); }, 500);
    }
    save.current = () => {
      map.renderer.textEdit.hideEditTextBox();
      update(true);
    };
    map.on('node_active', () => {
      const nodes = map.renderer.activeNodeList;
      setSelection(!nodes.length ? 'none' : nodes.some(n => n.isRoot) ? 'root' : 'branch');
    });
    map.on('node_tree_render_end', () => {
      if (initialized || !map.renderer.root || engine.current !== map) return;
      initialized = true;
      map.renderer.activeMultiNode([map.renderer.root]);
    });
    map.on('back_forward', (index, count) => setHistory({ undo: index > 0, redo: index + 1 < count }));
    map.on('scale', value => setScale(Math.round(value * 100)));
    map.on('layout_change', value => { setLayout(value); update(); });
    map.on('data_change', () => { if (engine.current === map) update(); });
    const observer = new ResizeObserver(() => { if (el.clientWidth && el.clientHeight) map.resize(); });
    observer.observe(el);
    return () => {
      document.removeEventListener('focusin', centerEditor);
      observer.disconnect();
      map.renderer.textEdit.hideEditTextBox();
      update();
      if (timer !== undefined) { clearTimeout(timer); void persist(version); }
      engine.current = null;
      map.destroy();
    };
  }, [file.id]);

  useLayoutEffect(() => {
    // 应用在父组件 effect 中写入 data-theme，等变量更新后再读颜色。
    const observer = new MutationObserver(() => {
      if (engine.current && canvas.current) engine.current.setThemeConfig(theme(canvas.current));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    function handleSave(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== saveKey.toLowerCase() || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      save.current();
    }
    window.addEventListener('keydown', handleSave, true);
    return () => window.removeEventListener('keydown', handleSave, true);
  }, [saveKey]);

  function run(command: string) {
    engine.current?.renderer.textEdit.hideEditTextBox();
    canvas.current?.focus();
    engine.current?.execCommand(command);
  }
  const groups = emojiGroups.map(({title, items}) => ({
    title, items: items.filter(({icon, name}) => (title + icon + name).includes(query.trim())),
  })).filter(group => group.items.length);

  function closeEmoji(icon?: string) {
    setPopup(null);
    const map = engine.current;
    if (!map) return;
    const { textEdit, activeNodeList } = map.renderer;
    const editor = textEdit.textEditNode;
    if (textEdit.showTextEdit && editor) {
      editor.focus();
      const selection = window.getSelection();
      const range = caret.current;
      if (selection && range && editor.contains(range.commonAncestorContainer)) {
        selection.removeAllRanges();
        selection.addRange(range);
      } else selection?.collapse(editor, editor.childNodes.length);
      // Use the native editing operation to preserve the undo stack and input events.
      if (icon) document.execCommand('insertText', false, icon);
    } else if (icon && activeNodeList.length === 1) {
      const node = activeNodeList[0];
      map.execCommand('SET_NODE_TEXT', node, node.getData('text') + icon);
      canvas.current?.focus();
    } else emojiTrigger.current?.focus();
  }

  if (failed) return <div className="lb-empty" role="alert">无法打开思维导图，原始内容已保留。<button onClick={onExit}>退出</button></div>;
  return <section className="mm-editor" data-selection={selection} onKeyDown={e => { if (e.key === 'Escape') setPan(false); }}>
    <div className="mm-canvas" ref={canvas} tabIndex={-1} aria-label="思维导图画布"/>
    {pan && <div className="mm-pan" onPointerDown={e => {
      if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
    }} onPointerMove={e => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) engine.current?.view.translateXY(e.movementX, e.movementY);
    }}/>}
    <header className="mm-header mm-panel">
      <button onClick={onExit}><X size={15}/>退出</button>
      <span className="mm-divider" aria-hidden="true"/>
      <Network size={16}/>
      <h1 className="mm-title" title={[folderName,file.title].filter(Boolean).join(' / ')} onDoubleClick={onRename}>{file.title}</h1>
    </header>
    {status && <div className="mm-status" role="status">{status === '保存失败' ? <button className="mm-retry" onClick={() => save.current()}>保存失败，重试</button> : status}</div>}
    <div className="mm-toolbar mm-panel" role="group" aria-label="思维导图工具栏">
      <div className="mm-tool">
        <button aria-label="新增同级" disabled={selection !== 'branch'} onClick={() => run('INSERT_NODE')}><ListPlus size={19}/></button>
        <span className="mm-tip" role="tooltip">新增同级 · Enter</span>
      </div>
      <div className="mm-tool">
        <button aria-label="新增子级" disabled={selection === 'none'} onClick={() => run('INSERT_CHILD_NODE')}><CornerDownRight size={19}/></button>
        <span className="mm-tip" role="tooltip">新增子级 · Tab</span>
      </div>
      <div className="mm-tool">
        <button ref={trigger} aria-label="布局" aria-expanded={showLayouts} aria-haspopup="dialog" onClick={() => {
          engine.current?.renderer.textEdit.hideEditTextBox();
          setPopup(showLayouts ? null : 'layout');
        }}><Network size={19}/></button>
        <span className="mm-tip" role="tooltip">布局</span>
      </div>
      <div className="mm-tool" onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }} onClick={e => e.stopPropagation()}>
        <button ref={emojiTrigger} aria-label="表情" aria-expanded={popup === 'emoji'} aria-haspopup="dialog"
          disabled={selection === 'none'} onClick={() => {
            if (popup === 'emoji') return closeEmoji();
            const selection = window.getSelection();
            const editor = engine.current?.renderer.textEdit.textEditNode;
            caret.current = selection?.rangeCount && editor?.contains(selection.anchorNode)
              ? selection.getRangeAt(0).cloneRange() : null;
            setQuery('');
            setPopup('emoji');
          }}><SmilePlus size={19}/></button>
        <span className="mm-tip" role="tooltip">表情</span>
      </div>
      <div className="mm-tool">
        <button aria-label="删除节点" disabled={selection !== 'branch'} onClick={() => run('REMOVE_NODE')}><Trash2 size={18}/></button>
        <span className="mm-tip" role="tooltip">删除节点</span>
      </div>
      {popup === 'emoji' && <section className="mm-panel mm-emojis" role="dialog" aria-label="插入表情" ref={panel}
        onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') closeEmoji();
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement) panel.current?.querySelector<HTMLButtonElement>('.mm-grid button')?.click();
        }}>
        <div className="mm-search">
          <input aria-label="搜索表情" placeholder="搜索表情" value={query} onChange={e => setQuery(e.target.value)}/>
          <button aria-label="关闭表情" onClick={() => closeEmoji()}><X size={16}/></button>
        </div>
        <div className="mm-results">
          {groups.map(({title, items}) => <div key={title}>
            <strong>{title}</strong>
            <div className="mm-grid">{items.map(({icon, name}) =>
              <button key={icon} title={name} aria-label={name} onClick={() => closeEmoji(icon)}>{icon}</button>)}</div>
          </div>)}
          {!groups.length && <p>未找到表情</p>}
        </div>
      </section>}
      {showLayouts && <section className="mm-panel mm-layouts" role="dialog" aria-label="布局" ref={panel} onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); setPopup(null); trigger.current?.focus(); }
      }}>
        <strong>布局</strong>
        {(Object.keys(previews) as Layout[]).map(id => <button key={id} aria-pressed={id === layout} onClick={() => {
          if (id !== layout) engine.current?.setLayout(id);
          setPopup(null);
          trigger.current?.focus();
        }}><LayoutPreview id={id}/>{layouts[id]}</button>)}
      </section>}
    </div>
    <div className="mm-controls">
      <div className="mm-panel">
        <button title="撤销" aria-label="撤销" disabled={!history.undo} onClick={() => run('BACK')}><Undo2 size={16}/></button>
        <button title="重做" aria-label="重做" disabled={!history.redo} onClick={() => run('FORWARD')}><Redo2 size={16}/></button>
      </div>
      <div className="mm-panel">
        <button title="拖动画布 (Esc 退出)" aria-label="拖动画布" aria-pressed={pan} onClick={e => {
          engine.current?.renderer.textEdit.hideEditTextBox();
          e.currentTarget.focus();
          setPan(!pan);
        }}><Hand size={16}/></button>
        <button title="缩小" aria-label="缩小" onClick={() => engine.current?.view.narrow()}><Minus size={15}/></button>
        <button className="mm-scale" title="适应画布" aria-label={`适应画布，当前 ${scale}%`} onClick={() => engine.current?.view.fit()}>{scale}%</button>
        <button title="放大" aria-label="放大" onClick={() => engine.current?.view.enlarge()}><Plus size={15}/></button>

      </div>
    </div>
  </section>;
}
