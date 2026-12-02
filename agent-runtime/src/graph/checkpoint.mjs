import { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { DatabaseSync } from "node:sqlite";
export class SQLiteSaver extends BaseCheckpointSaver {
  constructor(path) {
    super();
    this.db = new DatabaseSync(path);
    // Separate sidecars may share one library. Set the busy handler before any
    // journal/schema PRAGMA, so even simultaneous initialization can wait.
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA auto_vacuum=INCREMENTAL");
    this.db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS checkpoints(thread TEXT, ns TEXT, id TEXT, parent TEXT, checkpoint BLOB, metadata BLOB, PRIMARY KEY(thread,ns,id)); CREATE TABLE IF NOT EXISTS writes(thread TEXT, ns TEXT, id TEXT, task TEXT, idx INTEGER, channel TEXT, value BLOB, PRIMARY KEY(thread,ns,id,task,idx)); CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,value TEXT); CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,value TEXT); CREATE TABLE IF NOT EXISTS tool_cache(id TEXT PRIMARY KEY,value TEXT)",
    );
  }
  async getTuple(config) {
    const c = config.configurable ?? {},
      ns = c.checkpoint_ns ?? "";
    const row = c.checkpoint_id
      ? this.db
          .prepare("SELECT * FROM checkpoints WHERE thread=? AND ns=? AND id=?")
          .get(c.thread_id, ns, c.checkpoint_id)
      : this.db
          .prepare(
            "SELECT * FROM checkpoints WHERE thread=? AND ns=? ORDER BY id DESC LIMIT 1",
          )
          .get(c.thread_id, ns);
    if (!row) return undefined;
    return {
      config: {
        configurable: {
          thread_id: row.thread,
          checkpoint_ns: row.ns,
          checkpoint_id: row.id,
        },
      },
      checkpoint: await this.serde.loadsTyped("json", row.checkpoint),
      metadata: await this.serde.loadsTyped("json", row.metadata),
      parentConfig: row.parent
        ? {
            configurable: {
              thread_id: row.thread,
              checkpoint_ns: row.ns,
              checkpoint_id: row.parent,
            },
          }
        : undefined,
      pendingWrites: await Promise.all(
        this.db
          .prepare(
            "SELECT * FROM writes WHERE thread=? AND ns=? AND id=? ORDER BY task,idx",
          )
          .all(row.thread, row.ns, row.id)
          .map(async (w) => [
            w.task,
            w.channel,
            await this.serde.loadsTyped("json", w.value),
          ]),
      ),
    };
  }
  async put(config, checkpoint, metadata) {
    const c = config.configurable,
      ns = c.checkpoint_ns ?? "";
    const [, data] = await this.serde.dumpsTyped(checkpoint),
      [, meta] = await this.serde.dumpsTyped(metadata);
    this.db
      .prepare("INSERT OR REPLACE INTO checkpoints VALUES(?,?,?,?,?,?)")
      .run(c.thread_id, ns, checkpoint.id, c.checkpoint_id ?? null, data, meta);
    // Recovery needs the latest completed checkpoints; bound repeated full-state snapshots.
    const stale = this.db
      .prepare(
        "SELECT id FROM checkpoints WHERE thread=? AND ns=? ORDER BY id DESC LIMIT -1 OFFSET 3",
      )
      .all(c.thread_id, ns);
    for (const row of stale) {
      this.db
        .prepare("DELETE FROM writes WHERE thread=? AND ns=? AND id=?")
        .run(c.thread_id, ns, row.id);
      this.db
        .prepare("DELETE FROM checkpoints WHERE thread=? AND ns=? AND id=?")
        .run(c.thread_id, ns, row.id);
    }
    return {
      configurable: {
        thread_id: c.thread_id,
        checkpoint_ns: ns,
        checkpoint_id: checkpoint.id,
      },
    };
  }
  async putWrites(config, writes, taskId) {
    const c = config.configurable;
    for (let i = 0; i < writes.length; i++) {
      const [channel, value] = writes[i];
      const [, data] = await this.serde.dumpsTyped(value);
      this.db
        .prepare("INSERT OR REPLACE INTO writes VALUES(?,?,?,?,?,?,?)")
        .run(
          c.thread_id,
          c.checkpoint_ns ?? "",
          c.checkpoint_id,
          taskId,
          i,
          channel,
          data,
        );
    }
  }
  async *list(config, options = {}) {
    const rows = this.db
      .prepare(
        "SELECT thread,ns,id FROM checkpoints WHERE thread=? ORDER BY id DESC LIMIT ?",
      )
      .all(config.configurable.thread_id, options.limit ?? 100);
    for (const r of rows) {
      const tuple = await this.getTuple({
        configurable: {
          thread_id: r.thread,
          checkpoint_ns: r.ns,
          checkpoint_id: r.id,
        },
      });
      if (
        !options.before?.configurable?.checkpoint_id ||
        r.id < options.before.configurable.checkpoint_id
      )
        yield tuple;
    }
  }
  read(table, id) {
    const row = this.db
      .prepare(`SELECT value FROM ${this.table(table)} WHERE id=?`)
      .get(id);
    return row ? JSON.parse(row.value) : undefined;
  }
  save(table, id, value) {
    this.db
      .prepare(`INSERT OR REPLACE INTO ${this.table(table)} VALUES(?,?)`)
      .run(id, JSON.stringify(value));
  }
  table(t) {
    if (!["sessions", "receipts", "tool_cache"].includes(t))
      throw new Error("Invalid storage table");
    return t;
  }
  close() {
    this.db.close();
  }
}
