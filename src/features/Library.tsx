import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { FileText, FolderPlus, Network, Shapes, Table2, Upload, Clock3, MoreHorizontal, Plus, Search, Star, Tags, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { type ReaderState } from './Reader';
import { folderAncestors, descendants, moveNode, reorderNode, orderedChildren, type DropPosition, removeNode, uniqueTitle, duplicateNode, folderNameError, type LibraryNode, type Kind } from './library/model';
import './Library.css';
import { content } from '../services/content';
import FileIcon from '../components/FileIcon';
import Modal from '../components/Modal';
import FolderLocation from './library/FolderLocation';
import FolderCascader from './library/FolderCascader';
import { useTreeDrag } from './library/useTreeDrag';
import { tagStyle } from './library/tags';
import { isTauri } from '@tauri-apps/api/core';
import { closeFile, openFile } from '../services/files';
import { buildImportedNode, markdownDocument, pickImportFile, readBrowserImportFile, type ImportedFile } from '../services/libraryImport';
const Spreadsheet = lazy(() => import('./Spreadsheet'));
import { createMap, mapTitle } from './mindmap/snapshot';
const MindMap = lazy(() => import('./MindMap'));
const Whiteboard = lazy(() => import('./Whiteboard'));
const Reader = lazy(() => import('./Reader'));
const PreviewShell = lazy(() => import('./preview/PreviewShell'));
type Props = { createRequested?: boolean; onCreateHandled?: () => void; tagRequest?:{tag:string;version:number}; onSearch: () => void; searchKeyword?:string; initialDocumentId?:string; documentOpenVersion?:number; darkMode: boolean; saveKey: string; visible: boolean; onToggle: () => void; initialScope?: string; initialState?: ReaderState; onWelcome: () => void };
type Dialog = { type: 'create' | 'rename' | 'move' | 'delete'; id: string | null; kind?: Kind };
export default function Library({createRequested,onCreateHandled,tagRequest,onSearch,searchKeyword, initialDocumentId, documentOpenVersion=0, darkMode,saveKey,visible,onToggle,initialState,initialScope}:Props) {
 const persistence=useSyncExternalStore(content.subscribe,content.getSnapshot);
 const remoteGeneration=persistence.remoteGeneration;
 const libraryScope=useRef(persistence.data.libraryId);
 const nodes=persistence.data.library;
 const current=useRef(nodes); current.current=nodes;
 const [selected,setSelected]=useState<string|null>(initialDocumentId || null);
 const [activeTag,setActiveTag]=useState('');
 const [tagFilter,setTagFilter]=useState('');
 const [notice,setNotice]=useState('');
 const [dialogTouched,setDialogTouched]=useState(false);
 const finishDrop=async(source:string,id:string|null,position:DropPosition)=>{
  try {
   const next=reorderNode(current.current,source,id,position);
   if(!commit(next))return;
   const parent=next.find(n=>n.id===source)?.parentId;
   if(parent)setExpanded(v=>new Set([...v,parent]));
   await content.flush();
   setNotice('已移动并保存排序');
  }catch(e){setError(e instanceof Error?e.message:String(e));}
 };
 const {dragging,dropTarget,preview,startDrag}=useTreeDrag(nodes,visible,id=>setExpanded(v=>new Set([...v,id])),finishDrop);
 const [expanded,setExpanded]=useState(new Set<string>());
 const [scope,setScope]=useState(initialScope || '最近阅读');
 const [filter,setFilter]=useState('');
 useEffect(()=>{if(tagRequest){setSelected(null);setScope('全部标签');setActiveTag(tagRequest.tag);setTagFilter('');setFilter('');}},[tagRequest]);
 const [popup,setPopup]=useState<{type:'create'|'actions';id:string|null;x:number;y:number}|null>(null);
 const [dialog,setDialog]=useState<Dialog|null>(null);
 const [name,setName]=useState(''); const [target,setTarget]=useState(''); const [error,setError]=useState('');
 const [creating,setCreating]=useState(false);
 const creatingRef=useRef(false);
 const pendingCreate=useRef<string|null>(null);
 const [undo,setUndo]=useState<LibraryNode[]|null>(null);
 const fileInput=useRef<HTMLInputElement>(null);
 const importParent=useRef<string|null>(null);
 const addImportedFile=async(ref:ImportedFile)=>{try{const n=await buildImportedNode(current.current,importParent.current,ref);if(commit([...current.current,n])){setNotice(`已导入 ${ref.name}`);open(n);}}catch(e){setError(e instanceof Error?e.message:String(e));}};
 const importFile=async(parent:string|null)=>{importParent.current=parent;setPopup(null);try{if(isTauri()){const ref=await pickImportFile();if(ref)await addImportedFile(ref);}else fileInput.current?.click();}catch(e){setError(e instanceof Error?e.message:String(e));}};
 const popupRef=useRef<HTMLDivElement>(null);
 const commit=(next:LibraryNode[])=>{try {if(content.getSnapshot().data.libraryId!==libraryScope.current)throw new Error("资料库已切换");content.saveLibrary(next);current.current=next;setError('');return true;}catch{setError('本机存储写入失败，请先导出文档备份。');return false;}};
 useEffect(()=>{const close=(e:PointerEvent)=>{if(!(e.target as HTMLElement).closest('[data-library-trigger]')&&!popupRef.current?.contains(e.target as Node))setPopup(null);};const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')setPopup(null);};document.addEventListener('pointerdown',close);document.addEventListener('keydown',escape);return()=>{document.removeEventListener('pointerdown',close);document.removeEventListener('keydown',escape);};},[]);
 const patch=(id:string,patch:Partial<LibraryNode>)=>{const old=current.current.find(n=>n.id===id);if(!old||Object.entries(patch).every(([k,v])=>JSON.stringify(old[k as keyof LibraryNode])===JSON.stringify(v)))return true;return commit(current.current.map(n=>n.id===id?{...n,...patch,updatedAt:patch.visitedAt?n.updatedAt:Date.now()}:n));};
 const migrated=useRef(new Set<string>());
 useEffect(()=>{for(const n of nodes){if(n.kind!=='attachment'||!n.sourceGrant||!/\.(md|markdown)(?:（\d+）)?$/i.test(n.title)||migrated.current.has(n.id))continue;migrated.current.add(n.id);void (async()=>{try{const opened=await openFile(n.sourceGrant!);const response=await fetch(opened.url);if(!response.ok)throw new Error('无法读取原文件');const text=await response.text();await closeFile(opened);const doc=await markdownDocument(text);patch(n.id,{kind:'doc',content:doc.content,markdown:doc.markdown,sourceGrant:undefined,sourceRevision:undefined});}catch{/* 保留原附件预览，文件不可用时仍显示错误提示 */}})();}},[nodes]);
 const open=(n:LibraryNode)=>{if(n.kind==='folder'){setSelected(null);setScope(n.id);}else{setSelected(n.id);patch(n.id,{visitedAt:Date.now()});}setPopup(null);};
 // Search requests can arrive while this library stays mounted. Wait for the
 // requested node, then consume each request once so local navigation stays free.
 const openedRequest=useRef<{id:string;version:number}|null>(null);
 useEffect(()=>{
  if(!initialDocumentId)return;
  if(openedRequest.current?.id===initialDocumentId&&openedRequest.current.version===documentOpenVersion)return;
  const requested=nodes.find(node=>node.id===initialDocumentId&&node.kind!=='folder');
  if(!requested)return;
  openedRequest.current={id:initialDocumentId,version:documentOpenVersion};
  setExpanded(previous=>new Set([...previous,...folderAncestors(nodes,requested.id).map(folder=>folder.id)]));
  open(requested);
 },[initialDocumentId,documentOpenVersion,nodes]);
 const menu=(e:React.MouseEvent,type:'create'|'actions',id:string|null)=>{const r=e.currentTarget.getBoundingClientRect();setPopup({type,id,x:Math.min(r.left,innerWidth-230),y:Math.min(r.bottom+4,innerHeight-250)});};
 const begin=(type:Dialog['type'],id:string|null,kind?:Kind)=>{pendingCreate.current=null;setDialogTouched(false);setPopup(null);setError('');setDialog({type,id,kind});setName(type==='rename'?nodes.find(n=>n.id===id)?.title||'':kind==='folder'?'未命名文件夹':kind==='table'?'未命名表格.xlsx':kind==='mindmap'?mapTitle(''):kind==='whiteboard'?'未命名白板.excalidraw':'未命名文档');setTarget(type==='create'?(id||''):nodes.find(n=>n.id===id)?.parentId||'');};
 const act=async(id:string,action:string)=>{if(action==='收藏'){const n=current.current.find(n=>n.id===id);if(n)patch(id,{favorite:!n.favorite});}else if(action==='复制'){try{const n=await content.loadDocument(id);current.current=content.library();if(n){if(n.kind==='table'&&!n.content.startsWith('xlsx:')){setError('请先打开表格并保存，再创建副本。');return;}const copy=duplicateNode(current.current,n.id);if(commit([...current.current,copy]))setSelected(copy.id);}}catch(e){setError(String(e));}}else begin(action==='重命名'?'rename':action==='移动到'?'move':'delete',id);setPopup(null);};
 const submit=async(e:React.FormEvent)=>{e.preventDefault();if(!dialog||creatingRef.current)return;try {let next=current.current; if(dialog.type==='create'){if(dialog.kind==='folder'){const issue=folderNameError(next.filter(n=>n.id!==pendingCreate.current),target||null,name);if(issue){setError(issue);setDialogTouched(true);return;}}const n:LibraryNode={id:pendingCreate.current||crypto.randomUUID(),parentId:target||null,kind:dialog.kind||'doc',...(dialog.kind==='table'?{rows:[]}:{}),title:uniqueTitle(next.filter(v=>v.id!==pendingCreate.current),target||null,dialog.kind==='mindmap'?mapTitle(name):name.trim()||'未命名文档'),content:dialog.kind==='mindmap'?createMap(name):dialog.kind==='table'||dialog.kind==='whiteboard'?'':'<p><br></p>',tags:[],favorite:false,updatedAt:Date.now(),visitedAt:Date.now()};creatingRef.current=true;setCreating(true);
 try {
  // Flush before changing the tree so a failed save keeps the dialog and its input.
  {if(pendingCreate.current)await content.retry();else await content.flush();if(content.getSnapshot().data.libraryId!==libraryScope.current)throw new Error('资料库已切换');content.saveLibrary([...current.current.filter(v=>v.id!==n.id),n]);pendingCreate.current=n.id;await content.flush();}
  if(n.parentId){const parents=new Set<string>();let parent:string|null=n.parentId;while(parent&&!parents.has(parent)){parents.add(parent);parent=current.current.find(v=>v.id===parent)?.parentId||null;}setExpanded(v=>new Set([...v,...parents]));}
  open(n);if(n.kind==='folder'){setExpanded(v=>new Set([...v,n.id]));setNotice('文件夹已创建');}pendingCreate.current=null;setDialog(null);
 }catch(e){setError(`创建失败：${e instanceof Error?e.message:String(e)}，请重试。`);}
 finally{creatingRef.current=false;setCreating(false);}return;} const n=next.find(n=>n.id===dialog.id);if(!n)return;if(dialog.type==='rename')next=next.map(v=>v.id===n.id?{...v,title:uniqueTitle(next,n.parentId,n.kind==='mindmap'?mapTitle(name.trim()||n.title):name.trim()||n.title,n.id),updatedAt:Date.now()}:v);if(dialog.type==='move'){next=moveNode(next,n.id,target||null);const duplicate=next.find(v=>v.id===n.id)!;next=next.map(v=>v.id===n.id?{...v,title:uniqueTitle(next,target||null,duplicate.title,n.id)}:v);}if(dialog.type==='delete'){
 const targets=descendants(next,n.id);
 for(const row of next)if(targets.has(row.id)&&row.deferred)await content.loadDocument(row.id);
 next=content.library();
 setUndo(next.filter(v=>targets.has(v.id)));next=removeNode(next,n.id);}if(commit(next)){if(selected&&!next.some(v=>v.id===selected))setSelected(null);if(!next.some(v=>v.id===scope))setScope('最近阅读');if(target)setExpanded(v=>new Set([...v,...folderAncestors(next,target).map(f=>f.id),target]));setDialog(null);}}catch(e){setError(String(e instanceof Error?e.message:e));}};
 const treeKeys=(e:React.KeyboardEvent<HTMLDivElement>)=>{const button=(e.target as HTMLElement).closest<HTMLButtonElement>('.lb-node');if(!button||!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const buttons=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.lb-node'));const index=buttons.indexOf(button);const id=button.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId;const node=nodes.find(n=>n.id===id);if(e.key==='ArrowDown'||e.key==='ArrowUp')buttons[index+(e.key==='ArrowDown'?1:-1)]?.focus();if(e.key==='Home')buttons[0]?.focus();if(e.key==='End')buttons[buttons.length-1]?.focus();const hasChildren=node?.kind==='folder'&&nodes.some(n=>n.parentId===node.id);if(e.key==='ArrowRight'&&node?.kind==='folder'&&hasChildren){if(!expanded.has(node.id))setExpanded(v=>new Set([...v,node.id]));else buttons[index+1]?.focus();}if(e.key==='ArrowLeft'&&node){if(node.kind==='folder'&&hasChildren&&expanded.has(node.id))setExpanded(v=>{const next=new Set(v);next.delete(node.id);return next;});else if(node.parentId){const parent=buttons.find(b=>b.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId===node.parentId);parent?.focus();}}};
 const tree=(parentId:string|null,depth=0):React.ReactNode=>orderedChildren(nodes,parentId).map(n=>{const label=treeTitle(n);const folder=n.kind==='folder';const hasChildren=folder&&nodes.some(child=>child.parentId===n.id);const isOpen=hasChildren&&expanded.has(n.id);return <div role="treeitem" data-node-id={n.id} aria-expanded={folder&&hasChildren?isOpen:undefined} aria-selected={selected===n.id||(!selected&&scope===n.id)} key={n.id}><div className={`lb-tree-row${selected===n.id||(!selected&&scope===n.id)?' selected':''}${folder&&hasChildren&&isOpen?' expanded-folder':''}${dropTarget?.id===n.id?' lb-drop-'+dropTarget.position:''}${dragging?.id===n.id?' lb-drag-source':''}`} onPointerDown={e=>startDrag(e,n)} style={{marginLeft:depth*20,paddingLeft:8}}><button className="lb-node" onClick={()=>{if(!folder)open(n);else if(hasChildren)setExpanded(v=>{const next=new Set(v);if(next.has(n.id))next.delete(n.id);else next.add(n.id);return next;});}} aria-label={folder?(hasChildren?`${isOpen?'折叠':'展开'} ${label}`:label):label}>{folder&&hasChildren?<span className={`lb-triangle${isOpen?' expanded':''}`}/>:folder?<span className="lb-spacer"/>:null}{!folder&&<span className="lb-file-icon"><FileIcon kind={n.kind} title={n.title}/></span>}<span>{label}</span></button>{folder&&<button className="lb-small" aria-label={`在 ${label} 中新建`} data-library-trigger onClick={e=>menu(e,'create',n.id)}><Plus size={16}/></button>}<button className="lb-small" aria-label={`${label} 的更多操作`} data-library-trigger onClick={e=>menu(e,'actions',n.id)}><MoreHorizontal size={16}/></button></div>{folder&&hasChildren&&isOpen&&<div role="group">{tree(n.id,depth+1)}</div>}</div>;});
 useEffect(() => {
   if (!createRequested) return;
   if (!dialog) begin('create', null, 'doc');
   onCreateHandled?.();
 }, [createRequested]);
 const selectedFile=nodes.find(n=>n.id===selected);
 useEffect(()=>{
   if(!selectedFile?.deferred)return;
   let alive=true;
   void content.loadDocument(selectedFile.id).catch(e=>{if(alive)setError(String(e));});
   return ()=>{alive=false;};
 },[selectedFile?.id,selectedFile?.deferred]);
 const list=nodes.filter(n=>(scope==='最近文件'||scope==='最近阅读')?n.kind!=='folder'&&n.visitedAt>0:scope==='全部资料'?n.kind!=='folder':scope==='全部标签'?n.kind!=='folder'&&(!activeTag||n.tags.includes(activeTag)):scope==='我的收藏'?n.favorite:n.parentId===scope).filter(n=>n.title.toLowerCase().includes(filter.toLowerCase())).sort((a,b)=>(scope==='最近文件'||scope==='最近阅读')?b.visitedAt-a.visitedAt:b.updatedAt-a.updatedAt);
 useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>setNotice(''),3000);return()=>clearTimeout(timer);},[notice]);
 const allTags=Array.from(new Set(nodes.filter(n=>n.kind!=='folder').flatMap(n=>n.tags)));
 const visibleTags=allTags.filter(tag=>tag.toLocaleLowerCase().includes(tagFilter.trim().toLocaleLowerCase()));
 const documentPath=(node:LibraryNode)=>{
  if(node.sourcePath)return node.sourcePath;
  const parts=[/\.[^./]+$/.test(node.title)?node.title:`${node.title}.md`];const seen=new Set([node.id]);let parent=nodes.find(n=>n.id===node.parentId);
  while(parent&&!seen.has(parent.id)){seen.add(parent.id);parts.unshift(parent.title);parent=nodes.find(n=>n.id===parent!.parentId);}return parts.join('/');
 };
 const nameIssue=dialog?.type==='create'&&dialog.kind==='folder'?folderNameError(nodes.filter(n=>n.id!==pendingCreate.current),target||null,name):'';
 const forbidden=dialog?.id?descendants(nodes,dialog.id):new Set<string>();
 const showTree=visible;
 return <div className={`workspace-body lb-workspace${showTree?' is-tree-visible':''}`}>{showTree&&<aside className="library-panel reader-library"><button className="lb-mobile-directory lb-mobile-directory-close" aria-label="收起文件目录" onClick={onToggle}><PanelLeftClose size={18}/></button><label className="lb-search" onClick={onSearch}><Search size={15}/><input aria-label="搜索资料" placeholder="搜索资料" readOnly onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();onSearch();}}}/><kbd>⌘ K</kbd></label><nav className="library-shortcuts" aria-label="资料导航">{['最近阅读','全部标签'].map((value,i)=>{const Icon=[Clock3,Tags][i];return <button className={!selected&&scope===value?'selected':''} key={value} onClick={()=>{setSelected(null);setScope(value);setFilter('');}}><Icon size={16}/>{i===1?'标签分类':value}</button>;})}</nav><div className="library-divider"/><div className="library-section-heading folders-heading"><span>文件夹</span><button className="icon-button" aria-label="添加文件夹" onClick={()=>begin('create',null,'folder')}><Plus size={16}/></button></div><div ref={preview} className="lb-drag-preview" aria-hidden="true">{dragging&&<><FileIcon kind={dragging.kind} title={dragging.title}/><span>{dragging.title}</span></>}</div><div className={`lb-tree${dropTarget?.id===null?' lb-drop-root':''}${dragging?' lb-dragging':''}`} onKeyDown={treeKeys} role="tree" aria-label="资料文件树">{tree(null)}</div></aside>}
 <main className="main-content reading-content">{!showTree&&<button className="lb-mobile-directory lb-mobile-directory-open" aria-label="显示文件目录" onClick={onToggle}><PanelLeftOpen size={18}/></button>}{notice&&<div className="lb-undo" role="status">{notice}</div>}{error&&<div className="config-status" role="alert">{error}</div>}{undo&&<div className="lb-undo">已删除，可撤销。<button onClick={()=>{if(commit([...current.current,...undo.filter(n=>!current.current.some(v=>v.id===n.id))]))setUndo(null);}}>撤销删除</button><button aria-label="关闭撤销提示" onClick={()=>setUndo(null)}>×</button></div>}{selectedFile?.deferred?<div className="lb-empty" role="status">正在读取文档…</div>:selectedFile?.kind==='table'?<Suspense fallback={<div className="lb-empty">正在打开表格…</div>}><Spreadsheet onPersist={()=>content.flush()} key={selectedFile.id} file={selectedFile} onChange={p=>patch(selectedFile.id,p)} saveKey={saveKey} onToggleLibrary={onToggle} folderName={nodes.find(n=>n.id===selectedFile.parentId)?.title||''}/></Suspense>:selectedFile?.kind==='mindmap'?<Suspense fallback={<div className="lb-empty">正在打开思维导图…</div>}><MindMap onExit={()=>setSelected(null)} key={`${persistence.data.libraryId}-${selectedFile.id}-${remoteGeneration}`} file={selectedFile} onChange={value=>patch(selectedFile.id,{content:value})} onPersist={()=>content.getSnapshot().error?content.retry():content.flush()} saveKey={saveKey} folderName={nodes.find(n=>n.id===selectedFile.parentId)?.title||''} onRename={()=>act(selectedFile.id,'重命名')}/></Suspense>:selectedFile?.kind==='whiteboard'?<Suspense fallback={<div className="lb-empty">正在打开白板…</div>}><Whiteboard onPersist={()=>content.flush()} key={selectedFile.id} file={selectedFile} onChange={p=>patch(selectedFile.id,p)} saveKey={saveKey} darkMode={darkMode} onToggleLibrary={onToggle} folderName={nodes.find(n=>n.id===selectedFile.parentId)?.title||''}/></Suspense>:selectedFile && selectedFile.kind !== 'doc'?<Suspense fallback={<div className="lb-empty">正在加载预览…</div>}><PreviewShell key={selectedFile.id} grantId={selectedFile.sourceGrant} content={selectedFile.content} name={selectedFile.title} darkMode={darkMode} onToggleLibrary={onToggle}/></Suspense>:selectedFile?<Suspense fallback={<div className="lb-empty">正在打开文档…</div>}><Reader searchKeyword={searchKeyword} libraryTags={allTags} key={`${persistence.data.libraryId}-${selectedFile.id}-${remoteGeneration}`} document={selectedFile} onDocumentChange={p=>patch(selectedFile.id,p)} onDocumentAction={action=>act(selectedFile.id,action)} saveError={!!error || !!persistence.error} saveKey={saveKey} darkMode={darkMode} state={initialState || 'default'} folderPath={folderAncestors(nodes,selectedFile.id).map(folder=>folder.title)} onToggleLibrary={onToggle}/></Suspense>:scope==='全部标签'?<section className="lb-tags-page"><header className="lb-tags-topbar">标签分类</header><div className="lb-tags-layout"><aside className="lb-tags-sidebar"><label className="lb-search"><Search size={16}/><input aria-label="筛选标签" placeholder="筛选标签" value={tagFilter} onChange={e=>setTagFilter(e.target.value)}/></label><div className="lb-tag-options">{visibleTags.map(tag=><button key={tag} className={activeTag===tag?'selected':''} aria-pressed={activeTag===tag} onClick={()=>setActiveTag(tag)}><span className="tag-chip" style={tagStyle(tag,allTags,persistence.data.libraryId)}>{tag}</span><small>{nodes.filter(n=>n.kind!=='folder'&&n.tags.includes(tag)).length}</small></button>)}{!visibleTags.length&&<p className="lb-tag-empty">{tagFilter?'没有匹配的标签':'暂无标签'}</p>}</div></aside><div className="lb-tags-content"><h1>{activeTag?'#'+activeTag:'全部标签'}</h1><p>{list.length} 篇文档</p><div className="lb-tag-documents">{list.map((n,i)=><button key={n.id} onClick={()=>open(n)}><strong>{n.title}</strong><span>{documentPath(n)}</span>{i===0&&activeTag&&<em className="tag-chip" style={tagStyle(activeTag,allTags,persistence.data.libraryId)}>{activeTag}</em>}</button>)}</div>{!list.length&&<div className="lb-empty">这个标签下还没有文档</div>}</div></div></section>:<section className="lb-list"><div className="lb-list-heading"><div><h1>{nodes.find(n=>n.id===scope)?.title||scope}</h1>{scope!=='最近文件'&&scope!=='最近阅读'&&<p>{scope==='我的收藏'?'收藏的文件和文件夹':'当前文件夹中的内容'}</p>}</div></div>{scope==='全部标签'&&<div className="lb-tag-filters"><button className={!activeTag?'active':''} onClick={()=>setActiveTag('')}>全部</button>{Array.from(new Set(nodes.flatMap(n=>n.tags))).map(tag=><button className={activeTag===tag?'active':''} key={tag} onClick={()=>setActiveTag(tag)}>{tag}</button>)}</div>}<input className="file-filter" aria-label="筛选文章列表" placeholder="搜索文件名称…" value={filter} onChange={e=>setFilter(e.target.value)}/><div className="lb-list-columns"><span>名称</span><span>类型</span><span>更新时间</span></div>{list.map(n=><div className="lb-list-row" key={n.id}><button onClick={()=>open(n)}><span><FileIcon kind={n.kind} title={n.title}/></span><strong>{n.title}</strong></button><span>{({folder:'文件夹',doc:'文档',pdf:'PDF',image:'图片',table:'表格',whiteboard:'白板',mindmap:'思维导图',attachment:'附件'})[n.kind]}</span><time>{new Date(n.updatedAt).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai'})}</time><button className={`lb-row-action${n.favorite?' is-favorite':''}`} aria-pressed={n.favorite} aria-label={`${n.favorite?'取消收藏':'收藏'} ${n.title}`} onClick={()=>act(n.id,'收藏')}><Star size={16} fill={n.favorite?'currentColor':'none'}/></button><button className="lb-row-action" aria-label={`${n.title} 的列表操作`} data-library-trigger onClick={e=>menu(e,'actions',n.id)}><MoreHorizontal size={16}/></button></div>)}{!list.length&&<div className="lb-empty">{filter?'没有匹配的文件':scope==='我的收藏'?'还没有收藏，使用文件旁的“···”添加收藏':scope==='最近文件'?'还没有打开过文件，从左侧选择一篇文档开始':'这个文件夹为空，点击“新建”添加内容'}</div>}</section>}</main>
 <input ref={fileInput} type="file" hidden aria-label="导入资料文件" onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void readBrowserImportFile(file).then(addImportedFile).catch(error=>setError(error instanceof Error?error.message:String(error)));}}/>
 {popup&&<div className="lb-popup" ref={popupRef} role="menu" style={{left:popup.x,top:popup.y}}>{popup.type==='create'?<><button role="menuitem" onClick={()=>begin('create',popup.id,'doc')}><FileText size={16}/><span>文档</span></button><button role="menuitem" onClick={()=>begin('create',popup.id,'mindmap')}><Network size={16}/><span>思维导图</span></button><button role="menuitem" onClick={()=>begin('create',popup.id,'whiteboard')}><Shapes size={16}/><span>白板</span></button><button role="menuitem" onClick={()=>begin('create',popup.id,'table')}><Table2 size={16}/><span>表格</span></button><button role="menuitem" onClick={()=>void importFile(popup.id)}><Upload size={16}/><span>导入文件</span></button><button role="menuitem" onClick={()=>begin('create',popup.id,'folder')}><FolderPlus size={16}/><span>文件夹</span></button></>:['重命名','移动到','收藏',...(nodes.find(n=>n.id===popup.id)?.kind==='folder'?[]:['复制']),'删除'].map(a=><button role="menuitem" key={a} className={a==='删除'?'lb-danger':''} onClick={()=>act(popup.id!,a)}>{a==='收藏'&&nodes.find(n=>n.id===popup.id)?.favorite?'取消收藏':a.replace(/…$/, '')}</button>)}</div>}
 {dialog&&<Modal title={{create:`新建${dialog.kind==='folder'?'文件夹':dialog.kind==='table'?'表格':dialog.kind==='mindmap'?'思维导图':dialog.kind==='whiteboard'?'白板':'文档'}`,rename:'重命名',move:'移动到',delete:'确认删除'}[dialog.type]} onClose={()=>{if(!creatingRef.current){setDialog(null);setError('');}}} className="lb-dialog"><form onSubmit={submit} noValidate aria-busy={creating}>{dialog.type==='create'||dialog.type==='rename'?<><label>{dialog.kind==='folder'?'文件夹名称':'名称'}<input autoFocus aria-label={dialog.kind==='folder'?'文件夹名称':'名称'} aria-invalid={dialogTouched&&!!nameIssue} aria-describedby={nameIssue?'folder-name-error':undefined} maxLength={120} disabled={creating} value={name} onChange={e=>{setName(e.target.value);setDialogTouched(true);setError('');}} onFocus={e=>e.target.select()}/></label>{dialogTouched&&nameIssue&&<p className="lb-error" id="folder-name-error" role="alert">{nameIssue}</p>}{dialog.type==='create'&&<div className="lb-location-field"><span>创建位置</span><FolderLocation nodes={nodes} value={target} onChange={setTarget}/></div>}</>:dialog.type==='move'?<div className="lb-location-field"><span>目标文件夹</span><FolderCascader nodes={nodes.filter(n=>n.kind==='folder'&&!forbidden.has(n.id))} value={target} onChange={setTarget}/></div>:<p>删除“{nodes.find(n=>n.id===dialog.id)?.title}”{nodes.find(n=>n.id===dialog.id)?.kind==='folder'?'及其所有子文件':''}？删除后可撤销。</p>}{error&&!nameIssue&&<p className="lb-error" role="alert">{error}</p>}<footer><button type="button" autoFocus={dialog.type==='delete'} className="secondary-button" disabled={creating} onClick={()=>{setDialog(null);setError('');}}>取消</button><button type="submit" className="primary-button" disabled={!!nameIssue||creating}>{creating?'创建中…':dialog.type==='delete'?'删除':dialog.type==='create'?'创建':'确定'}</button></footer></form></Modal>}

 </div>;
}

const treeExtensions: Partial<Record<Kind, string[]>> = {
 doc: ['md', 'markdown', 'doc', 'docx', 'txt', 'htm', 'html'],
 mindmap: ['mindmap'],
 whiteboard: ['excalidraw', 'tldr'],
 table: ['xlsx', 'xls', 'csv', 'tsv', 'ods'],
};

function treeTitle({ kind, title }: LibraryNode) {
 // 重名编号和复制标记可能位于扩展名之后。
 const match = /^(.+)\.([a-z]+)((?:（(?:副本|\d+)）)*)$/i.exec(title);
 return match && treeExtensions[kind]?.includes(match[2].toLowerCase()) ? match[1] + match[3] : title;
}
