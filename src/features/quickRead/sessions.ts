import type { TraceRun } from '../../shared/agent/progress.ts';
import { createArticleDocument, type ArticleDocument } from './document.ts';
import type { QuickReadScope } from '../../services/quickRead.ts';

export interface ArticleTurn { incomplete?:string; sourceTurnId?:string; activity?:TraceRun; id: string; input: string; state: 'running' | 'ready' | 'error' | 'stopped'; phase: string; scope?: QuickReadScope; detail?: string; steps?: string[]; warnings?:number[]; analysis?: string; document?: ArticleDocument }
export interface QuickReadSession { deferred?:boolean; id: string; title: string; updatedAt: number; turns: ArticleTurn[]; selectedId?: string | null }
export interface QuickReadStore { activeId: string | null; sessions: QuickReadSession[] }

export function encodeSessions(store: QuickReadStore): string {
  return JSON.stringify({ version: 1, ...store }, (key, value) => key === 'file' ? undefined : value);
}

export function decodeSessions(raw: string | null): QuickReadStore {
  if (raw === null) return { activeId: null, sessions: [] };
  const data = JSON.parse(raw);
  const invalid = () => { throw new Error('快读会话记录无法读取，原始记录已保留。'); };
  if (data?.version !== 1 || !Array.isArray(data.sessions) || (data.activeId !== null && typeof data.activeId !== 'string')) return invalid();
  const ids = new Set<string>();
  const sessions: QuickReadSession[] = data.sessions.map((session: QuickReadSession) => {
    if (!session || typeof session.id !== 'string' || ids.has(session.id) || typeof session.title !== 'string' || !Number.isFinite(session.updatedAt) || !Array.isArray(session.turns)) return invalid();
    ids.add(session.id);
    return { ...session, turns: session.turns.map(turn => {
      if (!turn || typeof turn.id !== 'string' || typeof turn.input !== 'string' || typeof turn.phase !== 'string' || !['running', 'ready', 'error', 'stopped'].includes(turn.state)) return invalid();
      if (turn.document && (typeof turn.document.markdown !== 'string' || typeof turn.document.title !== 'string' || !Number.isFinite(turn.document.characters))) return invalid();
      if (turn.state === 'ready' && !turn.document) return invalid();
      return { ...turn, ...(turn.document ? { document: createArticleDocument(turn.document) } : {}), ...(turn.state === 'running' ? { state: 'stopped' as const, phase: '上次生成已中断，可重新编辑并发送。' } : {}) };
    }) };
  });
  return { sessions, activeId: sessions.some(session => session.id === data.activeId) ? data.activeId : null };
}

// Only old diagnostic data is expendable. Preserve the input and generated files.
export function trimReadingActivity(session:QuickReadSession):QuickReadSession{
 if(session.turns.length<=12)return session;
 const cutoff=session.turns.length-12;
 return {...session,turns:session.turns.map((turn,i)=>{
   if(i>=cutoff||turn.state==='running'||!(turn.activity||turn.steps||turn.incomplete))return turn;
   const {activity,steps,warnings,incomplete,...history}=turn;
   return history;
 })};
}
