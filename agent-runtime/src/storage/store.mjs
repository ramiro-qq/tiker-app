import { policy } from "./policy.mjs";
import { DatabaseSync } from "node:sqlite";
export class SQLiteSaver {
  constructor(path) {
    this.db = new DatabaseSync(path);
    // Separate sidecars may share one library. Set the busy handler before any
    // journal/schema PRAGMA, so even simultaneous initialization can wait.
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA auto_vacuum=INCREMENTAL");
    this.db.exec("PRAGMA cache_size=-2048; PRAGMA temp_store=FILE");
    this.db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,value TEXT); CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,value TEXT); CREATE TABLE IF NOT EXISTS tool_cache(id TEXT PRIMARY KEY,value TEXT)",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS draft_sizes ON sessions(length(CAST(value AS BLOB))) WHERE json_extract(value,'$.status')!='ready'");
    this.cacheEnabled = true;
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS active_runs(id TEXT PRIMARY KEY,expires INTEGER)",
    );
    this.db.prepare("DELETE FROM active_runs WHERE expires<?").run(Date.now());
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS cache_info(id TEXT PRIMARY KEY,kind TEXT,size INTEGER,expires INTEGER,touched INTEGER); CREATE INDEX IF NOT EXISTS cache_age ON cache_info(kind,touched); CREATE TRIGGER IF NOT EXISTS remove_info AFTER DELETE ON tool_cache BEGIN DELETE FROM cache_info WHERE id=old.id; END;",
    );
    this.db
      .prepare(
        "DELETE FROM tool_cache WHERE NOT EXISTS(SELECT 1 FROM cache_info m WHERE m.id=tool_cache.id AND m.expires>?)",
      )
      .run(Date.now());
  }
  read(table, id) {
    if (table === "tool_cache") {
      const now = Date.now();
      if (
        !this.db
          .prepare("UPDATE cache_info SET touched=? WHERE id=? AND expires>?")
          .run(now, id, now).changes
      )
        return undefined;
    }
    const row = this.db
      .prepare(`SELECT value FROM ${this.table(table)} WHERE id=?`)
      .get(id);
    return row ? JSON.parse(row.value) : undefined;
  }
  save(table, id, value, kind = "tool") {
    const data = JSON.stringify(value),
      size = Buffer.byteLength(data);
    const put = () =>
      this.db
        .prepare("INSERT OR REPLACE INTO " + this.table(table) + " VALUES(?,?)")
        .run(id, data);
    if (table === "tool_cache") {
      const [limit, ttl] = policy[kind];
      if (!this.cacheEnabled || size > limit) return;
      this.db.exec("SAVEPOINT cache_write");
      try {
        put();
        const now = Date.now();
        this.db
          .prepare("INSERT OR REPLACE INTO cache_info VALUES(?,?,?,?,?)")
          .run(id, kind, size, now + ttl, now);
        const total = this.db
          .prepare("SELECT sum(size) AS bytes FROM cache_info WHERE kind=?")
          .get(kind).bytes;
        if (total > limit * 0.9)
          this.db
            .prepare(
              "DELETE FROM tool_cache WHERE id IN (SELECT id FROM (SELECT id,sum(size) OVER(ORDER BY touched DESC,rowid DESC) running FROM cache_info WHERE kind=?) WHERE running>? AND id<>?)",
            )
            .run(kind, Math.floor(limit * 0.7), id);
        this.db.exec("RELEASE cache_write");
      } catch (error) {
        this.db.exec("ROLLBACK TO cache_write; RELEASE cache_write");
        throw error;
      }
      return;
    }
    if (table === "sessions" && value.status && value.status !== "ready") {
      this.db.exec("SAVEPOINT draft_write");
      try {
        put();
        const usage = this.db
          .prepare(
            "SELECT count(*) n, sum(length(CAST(value AS BLOB))) bytes FROM sessions INDEXED BY draft_sizes WHERE json_extract(value,'$.status')!='ready'",
          )
          .get();
        if (size > policy.task || usage.bytes > policy.drafts || usage.n > 30)
          throw Error(
            "执行草稿达到上限，已保留最近一次有效进度，请结束暂停任务或缩小范围",
          );
        this.db.exec("RELEASE draft_write");
      } catch (e) {
        this.db.exec("ROLLBACK TO draft_write; RELEASE draft_write");
        throw e;
      }
      return;
    }
    put();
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
