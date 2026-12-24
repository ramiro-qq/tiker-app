import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  decodeSessions,
  encodeSessions,
  type QuickReadStore,
} from "./sessions";

type Loaded = { revision: number; store: unknown };
export async function openReadingStore(libraryId: string) {
  const key = "tiker.quick-read.v1." + libraryId;
  const desktop = isTauri();

  let revision = 0;
  let store: QuickReadStore;
  if (desktop) {
    let loaded = await invoke<Loaded | { needsMigration: true }>(
      "reading_store",
      { expectedLibraryId: libraryId },
    );
    if ("needsMigration" in loaded) {
      const legacy = localStorage.getItem(key);
      decodeSessions(legacy);
      loaded = await invoke<Loaded>("reading_store", {
        expectedLibraryId: libraryId,
        legacy: legacy
          ? JSON.parse(legacy)
          : { version: 1, sessions: [], activeId: null },
      });
    }
    store = decodeSessions(JSON.stringify(loaded.store));
    revision = loaded.revision;
  } else store = decodeSessions(localStorage.getItem(key));

  // At most one in-flight write and one latest snapshot, even during bursts.
  let pending: QuickReadStore | undefined;
  let writing: Promise<void> | undefined;
  async function drain() {
    while (pending) {
      const next = pending;
      pending = undefined;
      const saved = await invoke<{ revision: number }>("reading_store", {
        expectedLibraryId: libraryId,
        revision,
        next: { ...next, version: 1 },
      });
      revision = saved.revision;
    }
  }
  return {
    store,
    key,
    desktop,
    async read(id: string) {
      if (writing) await writing;
      const loaded = await invoke<Loaded>("reading_store", {
        expectedLibraryId: libraryId,
        requested: id,
      });
      const item = decodeSessions(JSON.stringify(loaded.store)).sessions.find(
        (s) => s.id === id,
      );
      if (!item || item.deferred) throw Error("快读会话不存在，请重新加载");
      return item;
    },
    async save(next: QuickReadStore) {
      if (!desktop) {
        localStorage.setItem(key, encodeSessions(next));
        return;
      }
      pending = next;
      if (!writing)
        writing = drain().finally(() => {
          writing = undefined;
        });
      return writing;
    },
  };
}
