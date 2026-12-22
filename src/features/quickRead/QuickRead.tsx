import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { BookOpenText, Check, ChevronDown, Copy, Download, FileText, Globe, LoaderCircle, Plus, Trash2, X } from 'lucide-react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { models, type ModelSettings } from '../../services/models';
import { availableAgentModels, selectAgentModel } from '../../shared/agent/modelPolicy';
import { analyzeArticle, type QuickReadScope } from '../../services/quickRead';
import { validateArticleInput } from './input';
import { createArticleDocument, conversationWidth, splitQuickRead, type ArticleDocument } from './document';
import Composer from '../learning/Composer';
import PreviewControls from '../../components/PreviewControls';
import { content } from '../../services/content';
import { decodeSessions, encodeSessions, type ArticleTurn, type QuickReadSession, type QuickReadStore } from './sessions';
import '../Learning.css';
import './QuickRead.css';

function ReadProgress({ turn, draft }: { turn: ArticleTurn; draft?: ReturnType<typeof splitQuickRead> }) {
  const running = turn.state === 'running';
  const analysis = draft?.analysis || turn.analysis;
  const writing = !!draft?.markdown;
  const preview = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (preview.current) preview.current.scrollTop = preview.current.scrollHeight;
  }, [draft]);
  return <>
    {(running || turn.detail || analysis) && <details className="qr-progress" open={running && !writing}>
      <summary>{running && !writing ? '正在分析' : '分析过程'}</summary>
      {turn.detail && <p>{turn.detail}</p>}
      {analysis ? <p>{analysis}</p> : running && !writing && <p>{turn.phase}</p>}
    </details>}
    {(!running || writing) && <p className={`qr-phase${turn.state === 'error' ? ' qr-error' : ''}`} role={turn.state === 'error' ? 'alert' : undefined}>
      {running && <LoaderCircle size={14} className="qr-spinner"/>}{running ? '正在生成快读笔记…' : turn.phase}
    </p>}
    {writing && <div ref={preview} className="qr-stream" aria-live="off">{draft.markdown}</div>}
  </>;
}

export default function QuickRead({ visible }: { visible: boolean }) {
  const libraryId = useSyncExternalStore(content.subscribe, () => content.getSnapshot().data.libraryId);
  return <QuickReadWorkspace key={libraryId} visible={visible} storageKey={`tiker.quick-read.v1.${libraryId}`}/>;
}
function QuickReadWorkspace({ visible, storageKey }: { visible: boolean; storageKey: string }) {
  const [initial] = useState(() => {
    try { return { store: decodeSessions(localStorage.getItem(storageKey)), error: '' }; }
    catch { return { store: { sessions: [], activeId: null } as QuickReadStore, error: '快读会话读取失败，原始记录已保留，请恢复记录后重试。' }; }
  });
  const [store, setStore] = useState(initial.store);
  const current = useRef(store);
  const [storageError, setStorageError] = useState(initial.error);
  const [deleted, setDeleted] = useState<QuickReadSession | null>(null);
  const activeSession = store.sessions.find(session => session.id === store.activeId);
  const turns = activeSession?.turns ?? [];
  const selectedId = activeSession?.selectedId;
  const recent = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const commit = (next: QuickReadStore) => {
    current.current = next; setStore(next);
    try { localStorage.setItem(storageKey, encodeSessions(next)); setStorageError(''); }
    catch { setStorageError('快读会话未能保存，请释放本机空间后重试。当前内容仍保留在页面中。'); }
  };
  const patch = (id: string, change: (session: QuickReadSession) => QuickReadSession) => commit({ ...current.current, sessions: current.current.sessions.map(session => session.id === id ? change(session) : session) });
  const setSelectedId = (id: string | null) => { if (current.current.activeId) patch(current.current.activeId, session => ({ ...session, selectedId: id })); };
  const [drafts, setDrafts] = useState<Record<string, ReturnType<typeof splitQuickRead>>>({});
  const [text, setText] = useState('');
  const [scope, setScope] = useState<QuickReadScope>('page');
  const [modelList, setModelList] = useState<ModelSettings[]>([]);
  const [manualModelId, setModelId] = useState<string | null>(null);
  const modelId = selectAgentModel(modelList, manualModelId);
  const [modelLoading, setModelLoading] = useState(true);
  const [modelError, setModelError] = useState('');
  const [error, setError] = useState('');
  const [width, setWidth] = useState(620);
  const [availableWidth, setAvailableWidth] = useState(1200);
  const [copied, setCopied] = useState(false);
  const controllers = useRef(new Map<string, { id: string; sessionId: string; abort: AbortController }>());
  const input = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const resizing = useRef<{x: number; width: number} | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const running = turns.some(turn => turn.state === 'running');
  const [closingId, setClosingId] = useState<string | null>(null);
  const selected = turns.find(turn => turn.id === (selectedId ?? closingId))?.document;
  const panelOpen = !!selectedId && !!selected;
  useEffect(() => {
    if (!closingId) return;
    if (selectedId) { setClosingId(null); return; }
    const timer = setTimeout(() => setClosingId(null), 280);
    return () => clearTimeout(timer);
  }, [closingId, selectedId]);
  const loadModels = () => {
    setModelLoading(true);
    return models.load().then(config => {
      const list = availableAgentModels(config.models);
      setModelList(list); setModelError('');
    }).catch(reason => setModelError(`模型配置读取失败：${String(reason)}`))
      .finally(() => setModelLoading(false));
  };
  useEffect(() => { if (visible) void loadModels(); }, [visible]);
  useEffect(() => () => { controllers.current.forEach(active => active.abort.abort()); controllers.current.clear(); clearTimeout(copyTimer.current); }, []);
  useEffect(() => {
    if (!root.current) return;
    const observer = new ResizeObserver(entries => setAvailableWidth(entries[0].contentRect.width));
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (selectedId && visible) resultHeading.current?.focus({ preventScroll: true }); }, [selectedId, visible]);
  useEffect(() => { if (messages.current) messages.current.scrollTop = messages.current.scrollHeight; }, [turns.length, running, store.activeId]);
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(selected?.markdown ?? '', { async: false }), {
    ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'strong', 'em', 'blockquote', 'code', 'pre', 'br', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'del'], ALLOWED_ATTR: [],
  }), [selected]);
  const updateTurn = (sessionId: string, id: string, change: Partial<ArticleTurn>) => patch(sessionId, session => ({ ...session, updatedAt: Date.now(), turns: session.turns.map(turn => turn.id === id ? { ...turn, ...change } : turn) }));
  const stop = (id = current.current.activeId) => {
    const active = id ? controllers.current.get(id) : undefined;
    if (!active) return;
    controllers.current.delete(active.sessionId); active.abort.abort();
    updateTurn(active.sessionId, active.id, {state:'stopped', phase:'已停止，未生成文件。可重新发送文章。'});
  };
  const close = () => { setClosingId(selectedId ?? null); setSelectedId(null); requestAnimationFrame(() => input.current?.focus()); };
  const submit = async () => {
    if ((current.current.activeId && controllers.current.has(current.current.activeId)) || modelLoading || storageError) return;
    const issue = validateArticleInput(text, scope);
    if (issue || !modelId) { setError(issue || '请先在设置 → 模型配置中添加可用的自定义模型。'); return; }
    const sessionId = current.current.activeId ?? crypto.randomUUID();
    const active = { id: crypto.randomUUID(), sessionId, abort: new AbortController() };
    const submitted = text.trim();
    controllers.current.set(sessionId, active);
    const turn: ArticleTurn = {id:active.id,input:submitted,state:'running',scope,phase:scope === 'site' ? '正在遍历网站页面并生成快读文件…' : '正在读取文章并生成快读文件…'};
    const existing = current.current.sessions.find(session => session.id === sessionId);
    if (existing) patch(sessionId, session => ({ ...session, title: session.turns.length ? session.title : submitted.slice(0, 40), updatedAt: Date.now(), turns: [...session.turns, turn] }));
    else commit({ activeId: sessionId, sessions: [{ id: sessionId, title: submitted.slice(0, 40), updatedAt: Date.now(), turns: [turn] }, ...current.current.sessions] });
    setText(''); setError(''); setSelectedId(null); setCopied(false);
    try {
      const summary = await analyzeArticle(submitted, modelId, scope, {
        signal: active.abort.signal,
        progress: event => {
          if (controllers.current.get(sessionId) !== active) return;
          if (event.kind === 'response') {
            const draft = splitQuickRead(event.response ?? '');
            setDrafts(previous => ({ ...previous, [active.id]: draft }));
          } else {
            updateTurn(sessionId, active.id, {phase:event.label, detail:event.detail});
          }
        },
      });
      if (controllers.current.get(sessionId) !== active) return;
      const { analysis, markdown } = splitQuickRead(summary.markdown);
      const document = createArticleDocument({ ...summary, markdown });
      updateTurn(active.sessionId, active.id, {state:'ready',phase:'快读文件已生成',analysis,document});
      patch(sessionId, session => ({ ...session, title: session.turns.length === 1 ? document.title : session.title, selectedId: active.id }));
    } catch (reason) {
      if (controllers.current.get(sessionId) !== active || active.abort.signal.aborted) return;
      updateTurn(active.sessionId, active.id, {state:'error',phase:String(reason)});
    } finally {
      setDrafts(({ [active.id]: _, ...rest }) => rest);
      if (controllers.current.get(sessionId) === active) controllers.current.delete(sessionId);
    }
  };
  const resetInput = () => { setText(''); setError(''); setCopied(false); setScope('page'); requestAnimationFrame(() => input.current?.focus()); };
  const newSession = () => {
    if (storageError) return;
    const empty = current.current.sessions.find(session => !session.turns.length);
    if (empty) commit({ ...current.current, activeId: empty.id });
    else {
      const session: QuickReadSession = { id: crypto.randomUUID(), title: '新快读会话', updatedAt: Date.now(), turns: [] };
      commit({ sessions: [session, ...current.current.sessions], activeId: session.id });
    }
    resetInput();
  };
  const selectSession = (id: string) => { if (storageError) return; commit({ ...current.current, activeId: id }); resetInput(); };
  const deleteSession = (id: string) => {
    if (storageError) return;
    if (controllers.current.has(id)) stop(id);
    setDeleted(current.current.sessions.find(session => session.id === id) ?? null);
    const sessions = current.current.sessions.filter(session => session.id !== id);
    commit({ sessions, activeId: current.current.activeId === id ? sessions[0]?.id ?? null : current.current.activeId });
    resetInput();
  };
  const download = (document: ArticleDocument) => {
    const url = URL.createObjectURL(document.file);
    const anchor = window.document.createElement('a');
    anchor.href = url; anchor.download = document.name; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const copy = async () => {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(selected.markdown); setCopied(true);
      clearTimeout(copyTimer.current); copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch { setError('复制失败，请选中内容后手动复制。'); }
  };
  const composer = (home: boolean) => <Composer home={home} value={text} setValue={setText} onSend={() => void submit()} busy={running} onStop={() => stop()}
    modelId={modelId} availableModels={modelList} modelsLoading={modelLoading} modelError={modelError} onSelectModel={setModelId} onRefreshModels={() => { if (!running) void loadModels(); }} inputRef={input}
    label="文章链接或内容" modelLabel="快读模型" inputPlaceholder={scope === 'site' ? '粘贴网站链接，将遍历同一网站下的页面…' : '粘贴文章链接，或在这里放入文章内容…'} maxLength={160000} enterToSend allowQueue={false} sendLabel="分析文章"
    leading={<label className="tz-model-picker qr-scope-picker" title="选择快读范围">
      {scope === 'site' ? <Globe className="tz-model-icon" size={14} aria-hidden="true"/> : <FileText className="tz-model-icon" size={14} aria-hidden="true"/>}
      <select aria-label="快读范围" value={scope} disabled={running} onChange={event => setScope(event.target.value as QuickReadScope)}>
        <option value="page">单个网页</option>
        <option value="site">整个网站</option>
      </select>
      <ChevronDown size={14} aria-hidden="true"/>
    </label>}/>;
  const actualWidth = conversationWidth(width, availableWidth - 8);
  return <section className={`tz-root quick-read${panelOpen ? ' has-panel' : ''}`} style={{'--qr-chat-width':`${actualWidth}px`} as CSSProperties} hidden={!visible} aria-label="快读">
    {storageError && <div className="tz-storage-error" role="alert">{storageError}<button onClick={() => {
      if (initial.error) { try { const next = decodeSessions(localStorage.getItem(storageKey)); current.current = next; setStore(next); setStorageError(''); } catch { setStorageError(initial.error); } }
      else commit(current.current);
    }}>重试</button></div>}
    {deleted && <div className="tz-delete-feedback" role="status">已删除会话<button disabled={!!storageError} onClick={() => { commit({ ...current.current, sessions: [deleted, ...current.current.sessions] }); setDeleted(null); }}>撤销</button><button aria-label="关闭删除提示" onClick={() => setDeleted(null)}><X size={14}/></button></div>}
    <aside className="tz-history qr-history" aria-label="快读会话管理">
      <button className="tz-primary tz-new" disabled={!!storageError} onClick={newSession}><Plus size={15}/>新建会话</button>
      <div className="tz-history-list">{recent.map((session, index) => {
        const date = new Date(session.updatedAt).toLocaleDateString('zh-CN');
        const group = index === 0 || new Date(recent[index - 1].updatedAt).toLocaleDateString('zh-CN') !== date;
        return <div key={session.id}>{group && <p className="tz-date">{date === new Date().toLocaleDateString('zh-CN') ? '今天' : date}</p>}
          <div className={`tz-history-row${session.id === store.activeId ? ' selected' : ''}`}>
            <button className="tz-history-item" title={session.title} aria-current={session.id === store.activeId ? 'true' : undefined} onClick={() => selectSession(session.id)}><span>{session.title}</span></button>
            <button className="tz-delete-session" aria-label={`删除会话：${session.title}`} onClick={() => deleteSession(session.id)}><Trash2 size={15}/></button>
          </div></div>;
      })}</div>
      {!recent.length && <p className="qr-notice">暂无快读会话</p>}
    </aside>
    <div ref={root} className="qr-workspace">
    {!turns.length ? <main className="tz-home"><div className="tz-home-guide"><div className="tz-badge"><BookOpenText size={26}/></div><h1>读懂一篇文章，从这里开始</h1>{composer(true)}<p className="qr-notice">放入链接或正文，让重点与脉络一目了然。</p>{error && <p className="qr-error" role="alert">{error}</p>}{!modelLoading && !modelList.length && <p className="qr-notice">请先在设置 → 模型配置中添加可用的自定义模型。</p>}</div></main> : <>
      <div ref={conversation} className="qr-conversation">
        <header className="qr-page-heading"><BookOpenText size={18}/><span>{activeSession?.title ?? '快读'}</span></header>
        <div ref={messages} className="qr-messages" role="log" aria-label="快读对话列表" aria-live="polite">
          {turns.map(turn => <div className="qr-turn" key={turn.id}>
            <div className="tz-message user"><div className="tz-message-body qr-user-input">{turn.input}</div></div>
            <div className="qr-assistant"><BookOpenText size={18}/><div><ReadProgress turn={turn} draft={drafts[turn.id]}/>
              {turn.document && <div className="qr-file-card"><button className="qr-file-preview" onClick={() => {setSelectedId(turn.id);setCopied(false);}} aria-label={`预览 ${turn.document.name}`}><FileText size={23}/><span><strong>{turn.document.name}</strong><small>{turn.document.pages && turn.document.pages > 1 ? `${turn.document.pages} 页 · ` : ''}Markdown · {turn.document.characters.toLocaleString()} 字原文</small></span></button><button className="qr-icon" aria-label={`下载 ${turn.document.name}`} onClick={() => download(turn.document!)}><Download size={17}/></button></div>}
              {(turn.state === 'stopped' || turn.state === 'error') && <button className="qr-retry" disabled={running} onClick={() => {setText(turn.input);setScope(turn.scope === 'site' ? 'site' : 'page');input.current?.focus();}}>重新编辑并发送</button>}
            </div></div>
          </div>)}
        </div>
        <div className="qr-conversation-input">{error && <p className="qr-error" role="alert">{error}</p>}{composer(false)}</div>
      </div>
      <div className="qr-preview-slot" inert={!panelOpen}>
      {selected && <>
        <div className="qr-resizer" role="separator" aria-label="调整快读对话区域宽度" aria-controls="qr-article-panel" aria-orientation="vertical" aria-valuemin={360} aria-valuemax={Math.max(360, availableWidth - 408)} aria-valuenow={Math.round(actualWidth)} tabIndex={0}
          onPointerDown={event => {if (event.button !== 0) return;resizing.current={x:event.clientX,width:conversation.current?.getBoundingClientRect().width ?? actualWidth};event.currentTarget.setPointerCapture(event.pointerId);event.preventDefault();}}
          onPointerMove={event => {if (resizing.current) setWidth(conversationWidth(resizing.current.width + event.clientX - resizing.current.x, availableWidth - 8));}}
          onPointerUp={event => {resizing.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);}}
          onPointerCancel={() => {resizing.current=null;}} onLostPointerCapture={() => {resizing.current=null;}}
          onKeyDown={event => {if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;event.preventDefault();setWidth(conversationWidth(event.key==='Home'?360:event.key==='End'?availableWidth:actualWidth+(event.key==='ArrowRight'?20:-20),availableWidth - 8));}}/>
        <aside id="qr-article-panel" className="qr-result-panel workspace-preview" aria-label="文章主要内容" onKeyDown={event => {if(event.key==='Escape' && !event.defaultPrevented && !event.currentTarget.classList.contains('is-fullscreen')){event.stopPropagation();close();}}}>
          <header className="qr-result-header"><h2 ref={resultHeading} tabIndex={-1}>{selected.name}</h2><div><button className="qr-icon" aria-label={copied?'已复制':'复制总结'} onClick={() => void copy()}>{copied?<Check size={17}/>:<Copy size={17}/>}</button><button className="qr-icon" aria-label="下载文章文件" onClick={() => download(selected)}><Download size={17}/></button><PreviewControls visible={visible} onCollapse={close}/></div></header>
          {selected.sourceUrl && <p className="qr-source" title={selected.sourceUrl}>{selected.sourceUrl}</p>}
          <div className="qr-result-body"><article className="qr-markdown" dangerouslySetInnerHTML={{__html:html}}/></div>
        </aside>
      </>}
      </div>
    </>}
    </div>
  </section>;
}
