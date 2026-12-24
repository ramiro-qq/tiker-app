import {openReadingStore} from "./persistence";
import {FollowUps,TurnError} from "../../shared/agent/TurnActions";

import {CopyResponse} from "../../shared/agent/CopyResponse";
import MultiSelect from "../../components/MultiSelect";
import {useAgentPreferences} from "../../shared/agent/AgentPreferences";
import { ResponseProgress } from "../../shared/agent/ResponseProgress";
import { runWithUI } from "../../shared/agent/uiStream";
import { createTrace,finishTrace,type TraceRun } from "../../shared/agent/progress";
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { BookOpenText, Check, Copy, Download, FileText, Globe, Plus, Trash2, X } from 'lucide-react';
import { renderMermaidBlocks } from '../learning/mermaidBlocks';
import DOMPurify from 'dompurify';
import { models, type ModelSettings } from '../../services/models';
import { availableAgentModels, selectAgentModel } from '../../shared/agent/modelPolicy';
import { analyzeArticle, type QuickReadScope } from '../../services/quickRead';
import { validateArticleInput } from './input';
import { createArticleDocument, conversationWidth, isSafeFlowchart, parseArticleMarkdown, splitQuickRead, type ArticleDocument } from './document';
import Composer from '../learning/Composer';
import PreviewControls from '../../components/PreviewControls';
import { content } from '../../services/content';
import { trimReadingActivity, type ArticleTurn, type QuickReadSession, type QuickReadStore } from './sessions';
import '../Learning.css';
import './QuickRead.css';

function ReadProgress({turn,draft,thinking,keepReading}: {keepReading:boolean;turn:ArticleTurn; draft?:ReturnType<typeof splitQuickRead>;thinking?:string}){
  const [expanded,setExpanded]=useState(false);
  const wasWriting=useRef(false);
  const running=turn.state==='running';
  const analysis=draft?.analysis||turn.analysis;
  const writing=running&&!!draft?.markdown;
  const showBody=expanded||(wasWriting.current&&keepReading);
  useEffect(()=>{
    if(writing)wasWriting.current=true;
    else if(turn.document&&wasWriting.current){
      setExpanded(keepReading);
      wasWriting.current=false;
    }
  },[writing,turn.document,keepReading]);
  const body=writing?draft.markdown:showBody?turn.document?.markdown:undefined;
  const state=turn.state==='ready'?'done':turn.state;
  const legacy=turn.steps??[];
  const run:TraceRun=turn.activity?finishTrace(turn.activity,state):{
    ...createTrace(turn.id,turn.id,0),state,
    steps:legacy.map((step,i)=>{
      const [label,...rest]=step.split(' · ');
      return {id:String(i),label,detail:rest.join(' · '),startedAt:0,updatedAt:0,state:turn.warnings?.includes(i)?'warning':i===legacy.length-1?state:'done'};
    })
  };
  return <>
    <ResponseProgress run={run} scene="快读" preview={draft?.markdown||draft?.analysis||thinking} timed={!!turn.activity} phase={writing?'正在生成快读笔记':run.steps.length?undefined:turn.phase}>
      {running&&!writing&&thinking&&<div className="qr-thinking">分段整理{'\n'}{thinking}</div>}
    </ResponseProgress>
    {state==="error"&&turn.incomplete&&<details className="qr-incomplete" open><summary>未完成的内容</summary><div>{turn.incomplete}</div></details>}
    {analysis&&<p className="tz-trace-summary">{analysis}</p>}
    {state==='stopped'&&<p className='qr-notice' role="alert">{turn.phase}</p>}
    {turn.document&&<div><button type="button" className="agent-copy" aria-expanded={showBody} onClick={()=>setExpanded(!showBody)}>{showBody?'收起正文':'展开正文'}</button><CopyResponse text={turn.document.markdown}/></div>}
    {body&&<article className={writing?'qr-markdown qr-stream':'qr-markdown'} aria-live="off" dangerouslySetInnerHTML={{__html:DOMPurify.sanitize(parseArticleMarkdown(body),{
      ALLOWED_TAGS:['h1','h2','h3','h4','p','ul','ol','li','strong','em','blockquote','code','pre','br','hr','table','thead','tbody','tr','th','td','del'],ALLOWED_ATTR:[],ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false
    })}}/>}
  </>
}

export default function QuickRead({ visible }: { visible: boolean }) {
  const libraryId = useSyncExternalStore(content.subscribe, () => content.getSnapshot().data.libraryId);
  return <ReadingLoader key={libraryId} libraryId={libraryId} visible={visible}/>;
}
type ReadingStorage=Awaited<ReturnType<typeof openReadingStore>>;
function ReadingLoader({libraryId,visible}:{libraryId:string;visible:boolean}){
 const [storage,setStorage]=useState<ReadingStorage>();
 const [error,setError]=useState('');
 const [retry,setRetry]=useState(0);
 useEffect(()=>{
   let mounted=true;
   openReadingStore(libraryId).then(value=>{if(mounted)setStorage(value)}).catch(reason=>{if(mounted)setError(String(reason))});
   return ()=>{mounted=false};
 },[libraryId,retry]);
 if(!storage)return visible&&error?<div role="alert" className="tz-storage-error">快读记录读取失败，原数据已保留。{error}<button onClick={()=>{setError('');setRetry(n=>n+1)}}>重试</button></div>:null;
 return <QuickReadWorkspace visible={visible} storage={storage}/>;
}
function QuickReadWorkspace({visible,storage}:{visible:boolean;storage:ReadingStorage}){
  const storageKey=storage.key;
  const [store,setStore]=useState(storage.store);
  const navigation=useRef(0);
  const [pageSize,setPageSize]=useState(20);
  useEffect(()=>setPageSize(20),[store.activeId]);
  const current = useRef(store);
  const [storageError, setStorageError] = useState('');
  const [deleted, setDeleted] = useState<QuickReadSession | null>(null);
  const activeSession = store.sessions.find(session => session.id === store.activeId);
  const turns = activeSession?.turns ?? [];
  const selectedId = activeSession?.selectedId;
  const recent = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const commit = (next: QuickReadStore) => {
    current.current = next; setStore(next);
    void storage.save(next).then(()=>{
      if(current.current!==next)return;
      setStorageError('');
      if(storage.desktop){
        const compact={...next,sessions:next.sessions.map(s=>s.id===next.activeId||s.deferred||!s.turns.length||controllers.current.has(s.id)?s:{id:s.id,title:s.title,updatedAt:s.updatedAt,turns:[],deferred:true})};
        current.current=compact;setStore(compact);
      }
    }).catch(reason=>setStorageError('快读保存失败，当前内容仍在页面中。'+String(reason)));
  };
  const patch = (id: string, change: (session: QuickReadSession) => QuickReadSession) => commit({ ...current.current, sessions: current.current.sessions.map(session => session.id === id ? change(session) : session) });
  const setSelectedId = (id: string | null) => { if (current.current.activeId) patch(current.current.activeId, session => ({ ...session, selectedId: id })); };
  const [drafts, setDrafts] = useState<Record<string, ReturnType<typeof splitQuickRead>>>({});
  const [thinking, setThinking] = useState<Record<string, string>>({});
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
  const preferences = useAgentPreferences("reading",storageKey,{availableModels:modelList,selected:manualModelId,onSelectModel:id=>setModelId(id||null),onRefreshModels:()=>void loadModels()});
  const loadModels = () => {
    setModelLoading(true);
    return models.load().then(config => {
      const list = availableAgentModels(config.models);
      setModelList(list);
      const removed=manualModelId && !list.some(m=>m.id===manualModelId);
      if(removed)setModelId(null);
      setModelError(removed&&list.length?'已切回 '+list[0].name:'');
    }).catch(reason => setModelError(`模型配置读取失败：${String(reason)}`))
      .finally(() => setModelLoading(false));
  };
  useEffect(() => { if (visible) void loadModels(); }, [visible]);
  useEffect(() => () => { navigation.current++;controllers.current.forEach(active => active.abort.abort()); controllers.current.clear(); clearTimeout(copyTimer.current); }, []);
  useEffect(() => {
    if (!root.current) return;
    const observer = new ResizeObserver(entries => setAvailableWidth(entries[0].contentRect.width));
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (selectedId && visible) resultHeading.current?.focus({ preventScroll: true }); }, [selectedId, visible]);
  const followLatest = useRef(true);
  const [away,setAway]=useState(false);
  function jumpToLatest(){
    followLatest.current=true;
    setAway(false);
    if(messages.current)messages.current.scrollTop=messages.current.scrollHeight;
  }
  useEffect(() => {
    jumpToLatest();
  }, [turns.length, store.activeId]);
  useEffect(() => {
    const list = messages.current;
    if (running && list && followLatest.current) list.scrollTop = list.scrollHeight;
  }, [running, turns, thinking, drafts]);
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = article.current;
    if (!root || !selected || !visible) return;
    const fragment = DOMPurify.sanitize(parseArticleMarkdown(selected.markdown), {
      ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'strong', 'em', 'blockquote', 'code', 'pre', 'br', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'del'],
      ALLOWED_ATTR: ['class'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
    });
    for (const node of fragment.querySelectorAll('[class]')) {
      const diagram = node.matches('pre > code') && node.className.toLowerCase() === 'language-mermaid';
      node.removeAttribute('class');
      if (!diagram) continue;
      if (isSafeFlowchart(node.textContent ?? '')) {
        node.className = 'language-mermaid';
      } else {
        const message = document.createElement('p');
        message.setAttribute('role', 'status');
        message.textContent = '图解包含不支持的语法，已保留 Mermaid 源码。';
        node.parentElement?.before(message);
      }
    }
    root.replaceChildren(fragment);
    const controller = new AbortController();
    void renderMermaidBlocks(root, controller.signal);
    return () => controller.abort();
  }, [selected, visible]);
  const updateTurn = (sessionId: string, id: string, change: Partial<ArticleTurn>) => patch(sessionId, session => ({ ...session, updatedAt: Date.now(), turns: session.turns.map(turn => turn.id === id ? { ...turn, ...change } : turn) }));
  const stop = (id = current.current.activeId) => {
    const active = id ? controllers.current.get(id) : undefined;
    if (!active) return;
    controllers.current.delete(active.sessionId); active.abort.abort();
    const trace=current.current.sessions.find(s=>s.id===active.sessionId)?.turns.find(t=>t.id===active.id)?.activity;
    updateTurn(active.sessionId, active.id, {activity:trace&&finishTrace(trace,'stopped'),state:'stopped', phase:'已停止，未生成文件。可重新发送文章。'});
  };
  const close = () => { setClosingId(selectedId ?? null); setSelectedId(null); requestAnimationFrame(() => input.current?.focus()); };
  const submit = async (request?:{input:string;scope?:QuickReadScope;sourceTurnId?:string}) => {
    const source=request?.sourceTurnId?turns.find(t=>t.id===request.sourceTurnId)?.document:undefined;
    if(request?.sourceTurnId&&!source){setError("原笔记已不可用");return}
    const mode=request?.scope??scope;
    const raw=source?.markdown??request?.input??text;
    if ((current.current.activeId && controllers.current.has(current.current.activeId)) || modelLoading || storageError) return;
    const issue = validateArticleInput(raw, mode);
    if (issue || !modelId) { setError(issue || '请先在设置 → 模型配置中添加可用的自定义模型。'); return; }
    const sessionId = current.current.activeId ?? crypto.randomUUID();
    const active = { id: crypto.randomUUID(), sessionId, abort: new AbortController() };
    const submitted = raw.trim();
    controllers.current.set(sessionId, active);
    let activity=createTrace(active.id,active.id);
    let partial="";
    const turn: ArticleTurn = {activity,id:active.id,input:request?.input??submitted,sourceTurnId:request?.sourceTurnId,state:'running',scope:mode,phase:mode === 'site' ? '正在准备整站快读…' : '正在读取文章并生成快读文件…'};
    const existing = current.current.sessions.find(session => session.id === sessionId);
    if (existing) patch(sessionId, session => trimReadingActivity({ ...session, title: session.turns.length ? session.title : submitted.slice(0, 40), updatedAt: Date.now(), turns: [...session.turns, turn] }));
    else commit({ activeId: sessionId, sessions: [{ id: sessionId, title: submitted.slice(0, 40), updatedAt: Date.now(), turns: [turn] }, ...current.current.sessions] });
    if(!request)setText(''); setError(''); setSelectedId(null); setCopied(false);
    try {
      const preferencesForTurn=preferences.resolve();
      if(source)preferencesForTurn.prompt=("基于上一份笔记生成独立的新文档，重点回答用户追问「"+request?.input+"」。\n"+preferencesForTurn.prompt).slice(0,4000);
      const summary=await runWithUI(active.id,active.abort.signal,progress=>
        analyzeArticle(submitted,modelId,mode,preferencesForTurn,{signal:active.abort.signal,progress}),
        view=>{
          if(controllers.current.get(sessionId)!==active)return;
          const latest=view.steps.slice(-1)[0];
          const prior=activity.steps.slice(-1)[0];
          if(latest&&(view.steps.length!==activity.steps.length||latest.updatedAt!==prior?.updatedAt||latest.state!==prior?.state||latest.detail!==prior?.detail)){
            activity={...activity,steps:view.steps}
            updateTurn(sessionId,active.id,{activity})
          }
          partial=view.text||view.digest;
          if(view.text)setDrafts(previous=>({...previous,[active.id]:splitQuickRead(view.text)}));
          else if(view.digest)setThinking(previous=>({...previous,[active.id]:view.digest}));
        },true);
      if (controllers.current.get(sessionId) !== active) return;
      const { analysis, markdown } = splitQuickRead(summary.markdown);
      const document = createArticleDocument({ ...summary, markdown });
      updateTurn(active.sessionId, active.id, {activity:finishTrace(activity,'done'),state:'ready',phase:'快读文件已生成',analysis,document});
      patch(sessionId, session => ({ ...session, title: session.turns.length === 1 ? document.title : session.title, selectedId: current.current.activeId===sessionId&&!followLatest.current?null:active.id }));
    } catch (reason) {
      if (controllers.current.get(sessionId) !== active || active.abort.signal.aborted) return;
      updateTurn(active.sessionId, active.id, {incomplete:partial.length>16384?partial.slice(0,16384)+"…（仅保留前 16384 个字符）":partial,activity:finishTrace(activity,'error'),state:'error',phase:String(reason)});
    } finally {
      setDrafts(({ [active.id]: _, ...rest }) => rest);
      setThinking(({ [active.id]: _, ...rest }) => rest);
      if (controllers.current.get(sessionId) === active) controllers.current.delete(sessionId);
    }
  };
  const resetInput = () => { setText(''); setError(''); setCopied(false); setScope('page'); requestAnimationFrame(() => input.current?.focus()); };
  const newSession = () => {
    if (storageError) return;
    navigation.current++;
    const empty = current.current.sessions.find(session => !session.deferred&&!session.turns.length);
    if (empty) {commit({ ...current.current, activeId: empty.id });}
    else {
      const session: QuickReadSession = { id: crypto.randomUUID(), title: '新快读会话', updatedAt: Date.now(), turns: [] };
      commit({ sessions: [session, ...current.current.sessions], activeId: session.id });
    }
    resetInput();
  };
  const navigate=async(id:string,remove=false)=>{
    if(storageError)return;
    const ticket=++navigation.current;
    try{
      const item=current.current.sessions.find(s=>s.id===id);
      if(!item)return;
      const loaded=item.deferred?await storage.read(id):item;
      if(ticket!==navigation.current)return;
      if(remove){
        if(controllers.current.has(id))stop(id);
        setDeleted(item.deferred?loaded:current.current.sessions.find(s=>s.id===id)??null);
        const sessions=current.current.sessions.filter(s=>s.id!==id);
        commit({sessions,activeId:current.current.activeId===id?null:current.current.activeId});
      }else commit({...current.current,activeId:id,sessions:current.current.sessions.map(s=>s.id===id?loaded:s)});
      resetInput();
    }catch(reason){setError(String(reason))}
  };
  const selectSession=(id:string)=>void navigate(id);
  const deleteSession=(id:string)=>void navigate(id,true);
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
    modelId={modelId} availableModels={modelList} modelsLoading={modelLoading} modelError={modelError} onSelectModel={id=>setModelId(id||null)} onRefreshModels={() => { if (!running) void loadModels(); }} inputRef={input}
    label="文章链接或内容" modelLabel="快读模型" inputPlaceholder={scope === 'site' ? '粘贴网页链接，只读取同站相关页面，最多下钻 4 级…' : '粘贴文章链接，或在这里放入文章内容…'} maxLength={160000} enterToSend allowQueue={false} sendLabel="分析文章"
    leading={<div className="tz-model-picker qr-scope-picker">
      <MultiSelect single label="快读范围" value={[scope]} disabled={running}
        options={[{value:"page",label:"单页快读"},{value:"site",label:"整站快读"}]}
        onChange={([value])=>setScope(value==="site"?"site":"page")}/>
      {scope === 'site' ? <Globe className="tz-model-icon" size={14} aria-hidden="true"/> : <FileText className="tz-model-icon" size={14} aria-hidden="true"/>}
    </div>}/>;
  const actualWidth = conversationWidth(width, availableWidth - 8);
  return <section className={`tz-root quick-read${panelOpen ? ' has-panel' : ''}`} style={{'--qr-chat-width':`${actualWidth}px`} as CSSProperties} hidden={!visible} aria-label="快读">
    {storageError && <div className="tz-storage-error" role="alert">{storageError}<button onClick={() => {
      commit(current.current);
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
      {turns.length>0 && preferences.control()}
    </aside>
    {!turns.length && preferences.control()}
    <div ref={root} className="qr-workspace">
    {!turns.length ? <main className="tz-home"><div className="tz-home-guide"><div className="tz-badge"><BookOpenText size={26}/></div><h1>读懂一篇文章，从这里开始</h1>{composer(true)}<p className="qr-notice">放入链接或正文，让重点与脉络一目了然。</p>{error && <p className="qr-error" role="alert">{error}</p>}{!modelLoading && !modelList.length && <p className="qr-notice">请先在设置 → 模型配置中添加可用的自定义模型。</p>}</div></main> : <>
      <div ref={conversation} className="qr-conversation">
        <header className="qr-page-heading"><BookOpenText size={18}/><span>{activeSession?.title ?? '快读'}</span></header>
        <div ref={messages} onScroll={({ currentTarget: list }) => {
          followLatest.current = list.scrollHeight - list.clientHeight - list.scrollTop <= 24;
          setAway(!followLatest.current);
        }} className="qr-messages" role="log" aria-label="快读对话列表" aria-live="polite">
          {turns.length>pageSize&&<button className="tz-latest" onClick={()=>setPageSize(n=>n+20)}>加载更早的对话</button>}
          {turns.slice(-pageSize).map(turn => <div className="qr-turn" key={turn.id}>
            <div className="tz-message user"><div className="tz-message-body qr-user-input">{turn.input}</div></div>
            <div className="qr-assistant"><BookOpenText size={18}/><div><ReadProgress keepReading={away} turn={turn} draft={drafts[turn.id]} thinking={thinking[turn.id]}/>
              {turn.document && <div className="qr-file-card"><button className="qr-file-preview" onClick={() => {setSelectedId(turn.id);setCopied(false);}} aria-label={`预览 ${turn.document.name}`}><FileText size={23}/><span><strong>{turn.document.name}</strong><small>{turn.document.pages && turn.document.pages > 1 ? `${turn.document.pages} 页 · ` : ''}Markdown · {turn.document.characters.toLocaleString()} 字原文</small></span></button><button className="qr-icon" aria-label={`下载 ${turn.document.name}`} onClick={() => download(turn.document!)}><Download size={17}/></button></div>}
              {turn.document&&!running&&turn===turns[turns.length-1]&&<FollowUps questions={["提炼关键结论","举例说明","整理行动清单"]} send={input=>void submit({input,scope:"page",sourceTurnId:turn.id})}/>}
              {turn.state==="error"&&<TurnError message={turn.phase} disabled={running} retry={()=>void submit(turn)}/>}
              {turn.state==="stopped"&&<button className="qr-retry" disabled={running} onClick={()=>void submit(turn)}>重新发送</button>}
            </div></div>
          </div>)}
        </div>
        {away&&<button type="button" className="tz-latest" onClick={jumpToLatest}>回到最新 ↓</button>}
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
          <header className="agent-reader-header"><h2 ref={resultHeading} tabIndex={-1} title={selected.name}>{selected.name}</h2><div><button className="qr-icon" aria-label={copied?'已复制':'复制总结'} onClick={() => void copy()}>{copied?<Check size={17}/>:<Copy size={17}/>}</button><button className="qr-icon" aria-label="下载文章文件" onClick={() => download(selected)}><Download size={17}/></button><PreviewControls visible={visible} onCollapse={close}/></div></header>
          <div className="qr-result-body">
            {selected.sourceUrl && <p className="qr-source" title={selected.sourceUrl}>{selected.sourceUrl}</p>}
            <article ref={article} className="qr-markdown"/></div>
        </aside>
      </>}
      </div>
    </>}
    </div>
  </section>;
}
