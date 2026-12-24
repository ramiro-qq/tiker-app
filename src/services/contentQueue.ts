import type { LibraryNode } from '../features/library/model.ts';
import type { LearningStore } from '../features/learning/model.ts';

export interface ContentSnapshot {
  libraryId: string;
  revision: number;
  library: LibraryNode[];
  learning: LearningStore;
}
export type Collection = 'library' | 'learning';
export type CollectionValue = LibraryNode[] | LearningStore;
export interface ContentOperation { collection: Collection; base: CollectionValue; next: CollectionValue }
export interface ContentState { data: ContentSnapshot; pending: number; error: string; remoteGeneration: number }
interface Persistence {
  save: (collection: Collection, base: CollectionValue, next: CollectionValue) => Promise<ContentSnapshot>;
  journal: (operations: ContentOperation[]) => void;
}
const errorText = (error: unknown) => typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error);

// Durable recovery journal is written before accepting an edit. Backend remains the source of truth.
export class ContentQueue {
  private state: ContentState;
  private operations: ContentOperation[];
  private listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private io: Persistence;
  constructor(initial: ContentSnapshot, io: Persistence, recovered: ContentOperation[] = []) {
    this.io = io;
    this.operations = structuredClone(recovered);
    let data = structuredClone(initial);
    for (const op of recovered) data = { ...data, [op.collection]: structuredClone(op.next) };
    this.state = { data, pending: recovered.length, error: '', remoteGeneration: 0 };
  }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(patch: Partial<ContentState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }
  hydrate(data: ContentSnapshot) {
    if (this.state.pending || data.libraryId !== this.state.data.libraryId || data.revision !== this.state.data.revision) return false;
    this.update({data});
    return true;
  }
  write(collection: Collection, next: CollectionValue) {
    if (JSON.stringify(this.state.data[collection]) === JSON.stringify(next)) return;
    const op = { collection, base: structuredClone(this.state.data[collection]), next: structuredClone(next) };
    const operations = [...this.operations, op];
    this.io.journal(operations);
    this.operations = operations;
    this.update({ data: { ...this.state.data, [collection]: structuredClone(next) }, pending: operations.length });
    if (!this.state.error) this.start();
  }
  private start() {
    if (this.running) return;
    this.running = this.drain().finally(() => { this.running = null; });
  }
  private async drain() {
    while (this.operations.length) {
      const op = this.operations[0];
      try {
        const saved = await this.io.save(op.collection, op.base, op.next);
        const remaining = this.operations.slice(1);
        this.io.journal(remaining);
        this.operations = remaining;
        this.update({ data: remaining.length ? { ...this.state.data, revision: saved.revision } : saved, pending: remaining.length, error: '' });
      } catch (error) {
        this.update({ error: errorText(error), pending: this.operations.length });
        return;
      }
    }
  }
  async flush() {
    if (this.operations.length && !this.state.error) this.start();
    await this.running;
    if (this.state.error) throw new Error(this.state.error);
  }
  async retry() {
    await this.running;
    this.update({ error: '' });
    this.start();
    await this.flush();
  }
  acceptRemote(data: ContentSnapshot) {
    if (this.operations.length || data.libraryId !== this.state.data.libraryId || data.revision < this.state.data.revision) return false;
    if (JSON.stringify(data) !== JSON.stringify(this.state.data)) {
      this.update({ data, remoteGeneration: this.state.remoteGeneration + 1 });
    }
    return true;
  }
}

// The base is needed only for rows we changed. A separate list preserves drag order.
export function compactOperation(op: ContentOperation) {
  const before = Array.isArray(op.base) ? op.base : op.base.sessions;
  const after = Array.isArray(op.next) ? op.next : op.next.sessions;
  const old = new Map(before.map(row => [row.id, row] as const));
  const unchanged = new Set(after.filter(row => JSON.stringify(old.get(row.id)) === JSON.stringify(row)).map(row => row.id));
  const reduce = (value: CollectionValue) => Array.isArray(value)
    ? value.filter(row => !unchanged.has(row.id))
    : { ...value, sessions: value.sessions.filter(row => !unchanged.has(row.id)) };
  return { collection: op.collection, base: reduce(op.base), next: reduce(op.next), order: after.map(row => row.id) };
}

export function recoverOperations(snapshot: ContentSnapshot, journal: ReturnType<typeof compactOperation>[]): ContentOperation[] {
  let current = snapshot;
  return journal.map(op => {
    if (!Array.isArray(op.order) || !['library','learning'].includes(op.collection)) throw new Error('无效的恢复日志');
    const rows = (value: CollectionValue) => Array.isArray(value) ? value : value.sessions;
    const touched = new Set([...rows(op.base), ...rows(op.next)].map(row => row.id));
    const unchanged = rows(current[op.collection]).filter(row => !touched.has(row.id));
    const positions = new Map(op.order.map((id, i) => [id, i]));
    const expand = (value: CollectionValue): CollectionValue => {
      const list = [...rows(value), ...unchanged].sort((a,b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity));
      return (Array.isArray(value) ? list : { ...value, sessions: list }) as CollectionValue;
    };
    const result = { collection: op.collection, base: expand(op.base), next: expand(op.next) };
    current = { ...current, [op.collection]: result.next };
    return result;
  });
}
