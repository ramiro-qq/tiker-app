import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { compactOperation, recoverOperations, ContentQueue, type ContentSnapshot, type Collection, type CollectionValue } from './contentQueue';
import { type LibraryNode } from '../features/library/model';
import { parseStore, type LearningStore, type LearningSession } from '../features/learning/model';

let queue: ContentQueue | null = null;
let unlisten: (() => void) | undefined;
let unqueue: (() => void) | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const requireQueue = () => { if (!queue) throw new Error('资料存储尚未初始化，请重试打开应用。'); return queue; };
const legacy = (key: string) => { const raw = localStorage.getItem(key); return raw === null ? null : JSON.parse(raw); };
let maintenanceTimer: number | undefined;
let refreshRequested = false;
let refreshing = false;
async function loadOverview():Promise<ContentSnapshot> {
  const gzip = typeof DecompressionStream !== 'undefined';
  const reply = await invoke<ContentSnapshot|{gzip:string}>('content_load',{gzip});
  if (!('gzip' in reply)) return reply;
  try {
    const bytes=Uint8Array.from(atob(reply.gzip), c=>c.charCodeAt(0));
    const json=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(json).json();
  } catch {
    return invoke<ContentSnapshot>('content_load',{gzip:false});
  }
}
export async function refreshContent() {
  refreshRequested = true;
  if (refreshing || !isTauri()) return;
  refreshing = true;
  try {
    while (refreshRequested) {
      refreshRequested = false;
      const active = requireQueue();
      await active.flush();
      const snapshot = await loadOverview();
      if (queue === active && !active.acceptRemote(snapshot)) refreshRequested = active.getSnapshot().pending > 0;
    }
  } finally { refreshing = false; }
}
export async function initializeContent() {
  if (queue) await queue.flush();
  const desktop = isTauri();
  const snapshot = desktop ? await loadOverview() : {
    libraryId: 'browser-preview', revision: 0, library: legacy('tiker.library.v1') ?? [],
    learning: parseStore(localStorage.getItem('tiker.learning.v1')),
  };
  const journalKey = `tiker.content-pending.v2.${snapshot.libraryId}`;
  const recovered = desktop ? recoverOperations(snapshot, legacy(journalKey) ?? []) : [];
  unlisten?.(); unqueue?.();
  queue = new ContentQueue(snapshot, {
    save: desktop ? async (collection, base, next) => {
      const active = requireQueue();
      const patch=compactOperation({collection, base, next});
      const stableOrder=Array.isArray(base)&&Array.isArray(next)&&base.length===next.length&&base.every((n,i)=>n.id===next[i].id);
      const saved = await invoke<{revision:number;nodes:LibraryNode[]}>('content_save', { ...patch, order:stableOrder||collection==='learning'?[]:patch.order, expectedLibraryId: snapshot.libraryId });
      const data = active.getSnapshot().data;
      const changes = new Map(saved.nodes.map(n=>[n.id,n]));
      return { ...data, revision:saved.revision, [collection]:Array.isArray(next)
        ? next.map(n=>n.deferred?n:changes.get(n.id)??n) : next };
    } : async (collection, _base, next) => ({ ...requireQueue().getSnapshot().data, [collection]: next }),
    journal: operations => { if (desktop) { if (operations.length) localStorage.setItem(journalKey, JSON.stringify(operations.map(compactOperation))); else localStorage.removeItem(journalKey); } },
  }, recovered ?? []);
  unqueue = queue.subscribe(notify);
  if (desktop) unlisten = await listen<number>('content:changed', event => { const current = requireQueue(); void current.flush().then(() => {
    if (current === queue && current.getSnapshot().data.revision < event.payload) return refreshContent();
  }).catch(error => window.dispatchEvent(new CustomEvent('tiker:content-error', { detail: String(error) }))); });
  notify();
  if (recovered?.length) await queue.retry();
  window.clearInterval(maintenanceTimer);
  if (desktop) {
    const current = queue;
    const maintain = async () => {
      try {
        const result = await invoke<{historyWarning?:boolean}>('explore_config', {action:'storage.maintain', payload:{}});
        if (current === queue) window.dispatchEvent(new CustomEvent('tiker:history-warning', {detail: !!result.historyWarning}));
      } catch (error) { console.warn('后台存储维护未完成', error); }
    };
    void maintain();
    maintenanceTimer = window.setInterval(maintain, 30 * 60 * 1000);
  }
}
async function detail<T>(kind:string,id?:string,before?:number,cursor?:[number,string]) {
  const active=requireQueue();
  await active.flush();
  const data=active.getSnapshot().data;
  const value=await invoke<T>('content_detail',{kind,id,before,cursor,expectedLibraryId:data.libraryId});
  if (active!==queue) throw new Error('资料库已切换');
  return {active,data,value};
}
async function loadDocument(id:string):Promise<LibraryNode>{
  for (;;) {
    const existing=requireQueue().getSnapshot().data.library.find(n=>n.id===id);
    if(!existing)throw new Error('文档已删除');
    if(!existing.deferred)return existing;
    const {active,data,value}=await detail<LibraryNode>('document',id);
    if(data!==active.getSnapshot().data||active.getSnapshot().pending)continue;
    if(active.hydrate({...data,library:data.library.map(n=>n.id===id?value:n)}))return value;
  }
}
async function readStudy(id:string,before?:number):Promise<LearningSession>{
  for(;;){
    const {active,data,value}=await detail<LearningSession>('session',id,before);
    if(data!==active.getSnapshot().data)continue;
    const old=data.learning.sessions.find(s=>s.id===id);
    if(!old||old.deletedAt)throw new Error('会话已删除');
    if(before!=null && old.startSeq!==before)return old;
    const row=before==null?value:{...old,messages:[...value.messages,...old.messages],startSeq:value.startSeq};
    const learning={...data.learning,sessions:data.learning.sessions.map(s=>s.id===id?row:s)};
    if(active.hydrate({...data,learning}))return parseStore({sessions:[row],activeId:id}).sessions[0];
  }
}
async function readHistory(cursor:[number,string]){
  const {active,value}=await detail<LearningStore>('history',undefined,undefined,cursor);
  await active.flush();
  const data=active.getSnapshot().data;
  const ids=new Set(data.learning.sessions.map(s=>s.id));
  const learning={...data.learning,cursor:value.cursor,sessions:[...data.learning.sessions,...value.sessions.filter(s=>!ids.has(s.id))]};
  if(active!==queue||!active.hydrate({...data,learning}))throw new Error('历史记录已变化，请重试');
  return value;
}
export const content = {
  loadDocument,readStudy,readHistory,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  getSnapshot: () => requireQueue().getSnapshot(),
  library: () => structuredClone(requireQueue().getSnapshot().data.library),
  learning: () => structuredClone(requireQueue().getSnapshot().data.learning),
  write: (collection: Collection, next: CollectionValue) => requireQueue().write(collection, next),
  saveLibrary: (nodes: LibraryNode[]) => requireQueue().write('library', nodes),
  saveLearning: (store: LearningStore) => requireQueue().write('learning', store),
  flush: () => requireQueue().flush(),
  retry: () => requireQueue().retry(),
};
