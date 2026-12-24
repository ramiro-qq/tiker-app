// Persistent conversations are never included in the disposable runtime budget.
use crate::content_store::{self, ContentSnapshot};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    format!("会话存储失败：{e}")
}
use crate::storage::library as open;
use base64::{Engine, engine::general_purpose::STANDARD};
fn file_mut<'a>(session: &'a mut Value, scene: &str, i: usize) -> Option<&'a mut Value> {
    if scene == "reading" {
        session.get_mut("turns")?.get_mut(i)?.get_mut("document")
    } else {
        session.get_mut("files")?.get_mut(i)
    }
}
fn save(db: &mut Connection, scene: &str, store: &Value, expected: Option<i64>) -> Result<i64> {
    let tx = db.transaction().map_err(err)?;
    let result = save_rows(&tx, scene, store, expected, false)?;
    tx.commit().map_err(err)?;
    Ok(result)
}
fn save_rows(
    tx: &Connection,
    scene: &str,
    store: &Value,
    expected: Option<i64>,
    partial: bool,
) -> Result<i64> {
    let rev: i64 = tx
        .query_row(
            "SELECT revision FROM collections WHERE scene=?",
            [scene],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?
        .unwrap_or(0);
    if expected.is_some_and(|n| n != rev) {
        return Err("会话已在其他窗口更新，请重新打开后重试".into());
    }
    let meta = store
        .as_object()
        .ok_or("会话格式错误")?
        .iter()
        .filter(|(k, _)| k.as_str() != "sessions")
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let list = &store["sessions"];
    let mut ids = std::collections::HashSet::new();
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS retained(id TEXT PRIMARY KEY); DELETE FROM retained;",
    )
    .map_err(err)?;
    for (position, item) in list.as_array().ok_or("会话列表无效")?.iter().enumerate() {
        let id = item["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("缺少会话标识")?;
        if !ids.insert(id) {
            return Err("重复会话标识".into());
        }
        tx.execute("INSERT INTO retained VALUES(?)", [id])
            .map_err(err)?;
        if scene == "reading" && item["deferred"] == true {
            if rev == 0
                || tx
                    .execute(
                        "UPDATE sessions SET position=? WHERE scene=? AND id=?",
                        params![position, scene, id],
                    )
                    .map_err(err)?
                    != 1
            {
                return Err("快读会话索引已过期".into());
            }
            continue;
        }
        let mut hash = Sha256::new();
        serde_json::to_writer(&mut hash, item).map_err(err)?;
        let digest = format!("{:x}", hash.finalize());
        if tx
            .query_row(
                "SELECT digest FROM sessions WHERE scene=? AND id=?",
                params![scene, id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(err)?
            .as_ref()
            == Some(&digest)
        {
            tx.execute(
                "UPDATE sessions SET position=?1 WHERE scene=?2 AND id=?3 AND position<>?1",
                params![position, scene, id],
            )
            .map_err(err)?;
            continue;
        }
        let mut row = item.clone();
        let count = row[if scene == "reading" { "turns" } else { "files" }]
            .as_array()
            .map_or(0, Vec::len);
        tx.execute(
            "DELETE FROM refs WHERE scene=? AND session=?",
            params![scene, id],
        )
        .map_err(err)?;
        for i in 0..count {
            let Some(file) = file_mut(&mut row, scene, i) else {
                continue;
            };
            let Some(body) = file["markdown"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let hash = format!("{:x}", Sha256::digest(body.as_bytes()));
            tx.execute(
                "INSERT OR IGNORE INTO documents VALUES(?,?)",
                params![hash, body],
            )
            .map_err(err)?;
            tx.execute(
                "INSERT INTO refs VALUES(?,?,?,?)",
                params![scene, id, i, hash],
            )
            .map_err(err)?;
            file["markdown"] = Value::Null;
        }
        // Keep the session header small. Append and revise individual timeline rows.
        let timeline = if scene == "reading" {
            "turns"
        } else {
            "messages"
        };
        let offset = if partial && scene == "study" {
            row.as_object_mut()
                .and_then(|o| o.remove("startSeq"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as usize
        } else {
            0
        };
        let mut length = offset;
        if let Some(entries) = row.get_mut(timeline).and_then(Value::as_array_mut) {
            length += entries.len();
            for (seq, entry) in entries.iter().enumerate() {
                tx.prepare_cached("INSERT INTO entries VALUES(?,?,?,?) ON CONFLICT(scene,session,seq) DO UPDATE SET data=excluded.data WHERE data<>excluded.data")
                  .map_err(err)?.execute(params![scene,id,seq+offset,entry.to_string()]).map_err(err)?;
            }
            entries.clear();
        }
        tx.execute(
            "DELETE FROM entries WHERE scene=? AND session=? AND seq>=?",
            params![scene, id, length],
        )
        .map_err(err)?;
        tx.execute(
            "INSERT INTO sessions VALUES(?,?,?,?,?) ON CONFLICT(scene,id) DO UPDATE SET position=excluded.position,data=excluded.data,digest=excluded.digest",
            params![scene, id, position, row.to_string(),digest],
        )
        .map_err(err)?;
    }
    if !partial {
        tx.execute(
            "DELETE FROM sessions WHERE scene=? AND id NOT IN (SELECT id FROM retained)",
            [scene],
        )
        .map_err(err)?;
    }
    prune_documents(tx)?;
    tx.execute(
        "INSERT OR REPLACE INTO collections VALUES(?,?,?)",
        params![scene, rev + 1, Value::Object(meta).to_string()],
    )
    .map_err(err)?;
    if rev == 0 && load(&tx, scene)?.ok_or("迁移校验失败")?.1 != *store {
        return Err("迁移校验失败，保留旧数据".into());
    }
    Ok(rev + 1)
}
fn prune_documents(tx: &Connection) -> Result<()> {
    tx.execute_batch("DELETE FROM documents WHERE hash IN (SELECT hash FROM released_bodies) AND NOT EXISTS(SELECT 1 FROM refs WHERE refs.hash=documents.hash) AND NOT EXISTS(SELECT 1 FROM nodes WHERE body_hash=documents.hash); DELETE FROM released_bodies;").map_err(err)?;
    Ok(())
}
fn load(db: &Connection, scene: &str) -> Result<Option<(i64, Value)>> {
    load_view(db, scene, false, None)
}
fn load_view(
    db: &Connection,
    scene: &str,
    lazy: bool,
    requested: Option<&str>,
) -> Result<Option<(i64, Value)>> {
    load_range(db, scene, lazy, requested, None)
}
fn load_range(
    db: &Connection,
    scene: &str,
    lazy: bool,
    requested: Option<&str>,
    start: Option<usize>,
) -> Result<Option<(i64, Value)>> {
    let Some((rev, meta)) = db
        .query_row(
            "SELECT revision,meta FROM collections WHERE scene=?",
            [scene],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(err)?
    else {
        return Ok(None);
    };
    let mut result: Value = serde_json::from_str(&meta).map_err(err)?;
    if let Some(id) = requested {
        result["activeId"] = json!(id);
    }
    let active = result["activeId"].as_str();
    let stmt_sql = if scene == "study" && requested.is_some() {
        "SELECT id,data FROM sessions WHERE scene=?1 AND id=?4"
    } else {
        "SELECT id,CASE WHEN ?2 AND id IS NOT ?3 THEN json_object('id',id,'title',json_extract(data,'$.title'),'updatedAt',json_extract(data,'$.updatedAt'),'turns',json_array(),'deferred',json('true')) ELSE data END FROM sessions WHERE scene=?1 AND (?4 IS NULL OR id=?4) ORDER BY position"
    };
    let mut stmt = db.prepare(stmt_sql).map_err(err)?;
    let mut docs=db.prepare("SELECT idx,markdown FROM refs LEFT JOIN documents ON documents.hash=refs.hash WHERE scene=? AND session=?").map_err(err)?;
    let mut sessions = vec![];
    let mut rows = stmt
        .query(params![
            scene,
            lazy,
            active,
            if scene == "study" { requested } else { None }
        ])
        .map_err(err)?;
    while let Some(row) = rows.next().map_err(err)? {
        let id: String = row.get(0).map_err(err)?;
        let mut session: Value =
            serde_json::from_str(&row.get::<_, String>(1).map_err(err)?).map_err(err)?;
        if lazy && session["deferred"] == true {
            sessions.push(session);
            continue;
        }
        let timeline = if scene == "reading" {
            "turns"
        } else {
            "messages"
        };
        if let Some(entries) = session.get_mut(timeline).and_then(Value::as_array_mut) {
            let mut stmt = db
                .prepare_cached(
                    "SELECT data FROM entries WHERE scene=? AND session=? AND seq>=? ORDER BY seq",
                )
                .map_err(err)?;
            let mut entries_rows = stmt
                .query(params![scene, id, start.unwrap_or(0)])
                .map_err(err)?;
            while let Some(entry) = entries_rows.next().map_err(err)? {
                entries.push(
                    serde_json::from_str(&entry.get::<_, String>(0).map_err(err)?).map_err(err)?,
                );
            }
        }
        let mut files = docs.query(params![scene, id]).map_err(err)?;
        while let Some(doc) = files.next().map_err(err)? {
            file_mut(&mut session, scene, doc.get(0).map_err(err)?).ok_or("文档索引损坏")?["markdown"] =
                Value::String(doc.get(1).map_err(err)?);
        }
        sessions.push(session)
    }
    result["sessions"] = Value::Array(sessions);
    Ok(Some((rev, result)))
}

fn object_path(dir: &Path, hash: &str) -> Result<std::path::PathBuf> {
    if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("非法对象地址".into());
    }
    let root = dir.join("objects");
    let sub = root.join(&hash[..2]);
    let path = sub.join(hash);
    if root.is_symlink() || sub.is_symlink() || path.is_symlink() {
        return Err("对象不允许符号链接".into());
    }
    Ok(path)
}
pub fn publish(dir: &Path, snapshot: &ContentSnapshot) -> Result<()> {
    publish_collection(dir, snapshot, None)
}
pub fn publish_collection(
    dir: &Path,
    snapshot: &ContentSnapshot,
    collection: Option<&str>,
) -> Result<()> {
    let mut db = open(dir)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(err)?;
    tx.execute("INSERT INTO library VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision WHERE library.id=excluded.id",params![snapshot.library_id,snapshot.revision]).map_err(err).and_then(|n|if n==1{Ok(())}else{Err("资料库不匹配".into())})?;
    let patch = collection == Some("patch");
    if collection != Some("learning") {
        tx.execute_batch("CREATE TEMP TABLE live_nodes(id TEXT PRIMARY KEY);")
            .map_err(err)?;
        for (pos, node) in snapshot.library.iter().enumerate() {
            let id = node["id"].as_str().ok_or("缺少节点 ID")?;
            let pos = if patch {
                let (position, raw): (usize, String) = tx
                    .query_row("SELECT position,data FROM nodes WHERE id=?", [id], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })
                    .map_err(err)?;
                if node["deferred"] == true {
                    let old: Value = serde_json::from_str(&raw).map_err(err)?;
                    let mut meta = node.clone();
                    let fields = meta.as_object_mut().ok_or("节点格式错误")?;
                    fields.remove("content");
                    fields.remove("deferred");
                    for key in ["markdown", "rows"] {
                        if let Some(value) = old.get(key) {
                            fields.insert(key.to_owned(), value.clone());
                        }
                    }
                    tx.execute(
                        "UPDATE nodes SET title=?,data=? WHERE id=?",
                        params![node["title"].as_str(), meta.to_string(), id],
                    )
                    .map_err(err)?;
                    continue;
                }
                position
            } else {
                pos
            };
            tx.execute("INSERT INTO live_nodes VALUES(?)", [id])
                .map_err(err)?;
            if node["deferred"] == true {
                tx.prepare_cached("UPDATE nodes SET position=?1 WHERE id=?2 AND position<>?1")
                    .map_err(err)?
                    .execute(params![pos, id])
                    .map_err(err)?;
                continue;
            }
            let mut meta = node.clone();
            let mut body = None;
            let mut object = None;
            if let Some(text) = node["content"].as_str() {
                meta.as_object_mut().unwrap().remove("content");
                if let Some(data) = text
                    .strip_prefix("xlsx:")
                    .filter(|_| node["kind"] == "table")
                {
                    let bytes = STANDARD.decode(data).map_err(err)?;
                    let hash = content_store::source_fingerprint(&bytes);
                    let path = object_path(dir, &hash)?;
                    if !path.exists() {
                        std::fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
                        content_store::atomic_bytes(&path, &bytes)?;
                        #[cfg(unix)]
                        std::fs::File::open(path.parent().unwrap())
                            .and_then(|f| f.sync_all())
                            .map_err(err)?;
                    }
                    tx.execute(
                        "INSERT OR IGNORE INTO objects VALUES(?,?)",
                        params![hash, bytes.len()],
                    )
                    .map_err(err)?;
                    object = Some(hash);
                } else {
                    let hash = content_store::source_fingerprint(text.as_bytes());
                    tx.execute(
                        "INSERT OR IGNORE INTO documents VALUES(?,?)",
                        params![hash, text],
                    )
                    .map_err(err)?;
                    body = Some(hash);
                }
            }
            tx.prepare_cached("INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,kind=excluded.kind,title=excluded.title,position=excluded.position,data=excluded.data,body_hash=excluded.body_hash,object_hash=excluded.object_hash WHERE (position,data,body_hash,object_hash) IS NOT (excluded.position,excluded.data,excluded.body_hash,excluded.object_hash)").map_err(err)?.execute(params![id,node["parentId"].as_str(),node["kind"].as_str(),node["title"].as_str(),pos,meta.to_string(),body,object]).map_err(err)?;
        }
        if !patch {
            tx.execute(
                "DELETE FROM nodes WHERE id NOT IN (SELECT id FROM live_nodes)",
                [],
            )
            .map_err(err)?;
        }
    }
    if !patch && collection != Some("library") {
        save_rows(&tx, "study", &snapshot.learning, None, collection.is_some())?;
    } else {
        prune_documents(&tx)?;
    }
    tx.commit().map_err(err)
}
pub fn read(dir: &Path) -> Result<ContentSnapshot> {
    let mut db = open(dir)?;
    let tx = db.transaction().map_err(err)?;
    let (library_id, revision) = tx
        .query_row("SELECT id,revision FROM library", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(err)?;
    let learning = load(&tx, "study")?.ok_or("探知会话缺失")?.1;
    let mut stmt=tx.prepare("SELECT data,markdown,object_hash FROM nodes LEFT JOIN documents ON hash=body_hash ORDER BY position").map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    let mut library = vec![];
    while let Some(row) = rows.next().map_err(err)? {
        library.push(decode_node(dir, row)?);
    }
    Ok(ContentSnapshot {
        library_id,
        revision,
        library,
        learning,
    })
}
fn decode_node(dir: &Path, row: &rusqlite::Row) -> Result<Value> {
    let mut node: Value =
        serde_json::from_str(&row.get::<_, String>(0).map_err(err)?).map_err(err)?;
    if let Some(body) = row.get::<_, Option<String>>(1).map_err(err)? {
        node["content"] = json!(body);
    }
    if let Some(hash) = row.get::<_, Option<String>>(2).map_err(err)? {
        let bytes = std::fs::read(object_path(dir, &hash)?).map_err(err)?;
        if content_store::source_fingerprint(&bytes) != hash {
            return Err("工作簿校验失败".into());
        }
        node["content"] = json!(format!("xlsx:{}", STANDARD.encode(bytes)));
    }
    Ok(node)
}
pub fn node(db: &Connection, dir: &Path, id: &str) -> Result<Option<Value>> {
    let mut stmt=db.prepare_cached("SELECT data,markdown,object_hash FROM nodes LEFT JOIN documents ON hash=body_hash WHERE id=?").map_err(err)?;
    let mut rows = stmt.query([id]).map_err(err)?;
    rows.next()
        .map_err(err)?
        .map(|r| decode_node(dir, r))
        .transpose()
}
pub fn session(db: &Connection, id: &str, start: usize) -> Result<Option<Value>> {
    let Some((_, mut store)) = load_range(db, "study", false, Some(id), Some(start))? else {
        return Ok(None);
    };
    Ok(store["sessions"].as_array_mut().and_then(Vec::pop))
}
pub fn first_seq(db: &Connection, id: &str, before: i64) -> Result<usize> {
    db.query_row("SELECT coalesce((SELECT seq FROM entries WHERE scene='study' AND session=? AND seq<? AND json_extract(data,'$.role')='user' ORDER BY seq DESC LIMIT 1 OFFSET 19),0)",params![id,before],|r|r.get(0)).map_err(err)
}
pub fn study_page(db: &Connection, cursor: Option<(i64, String)>) -> Result<Value> {
    let (at, id) = cursor.unwrap_or((i64::MAX, String::new()));
    let mut stmt=db.prepare("SELECT id,json_extract(data,'$.title'),json_extract(data,'$.updatedAt') FROM sessions WHERE scene='study' AND json_extract(data,'$.deletedAt') IS NULL AND (json_extract(data,'$.updatedAt'),id)<(?,?) ORDER BY json_extract(data,'$.updatedAt') DESC,id DESC LIMIT 31").map_err(err)?;
    let mut rows = stmt.query(params![at, id]).map_err(err)?;
    let mut sessions = vec![];
    while let Some(row) = rows.next().map_err(err)? {
        let id: String = row.get(0).map_err(err)?;
        let title: String = row.get(1).map_err(err)?;
        let updated: i64 = row.get(2).map_err(err)?;
        sessions.push(json!({"id":id,"title":title,"updatedAt":updated,"createdAt":updated,"deferred":true,"messages":[],"files":[],"sources":[],"pending":"","error":"","stage":0,"status":"idle","archivedCount":0}));
    }
    let more = sessions.len() > 30;
    sessions.truncate(30);
    let cursor = if more {
        let last = &sessions[29];
        json!([last["updatedAt"], last["id"]])
    } else {
        Value::Null
    };
    Ok(json!({"sessions":sessions,"cursor":cursor,"activeId":null}))
}
pub fn tree(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt = db
        .prepare("SELECT json_remove(data,'$.markdown','$.rows') FROM nodes ORDER BY position")
        .map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    let mut nodes = vec![];
    while let Some(row) = rows.next().map_err(err)? {
        let mut node: Value =
            serde_json::from_str(&row.get::<_, String>(0).map_err(err)?).map_err(err)?;
        node["content"] = json!("");
        if node["kind"] != "folder" {
            node["deferred"] = json!(true);
        }
        nodes.push(node);
    }
    Ok(nodes)
}
pub fn summary(db: &Connection) -> Result<ContentSnapshot> {
    let (library_id, revision) = db
        .query_row("SELECT id,revision FROM library", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(err)?;
    let mut learning = study_page(db, None)?;
    if let Some(active) = learning["sessions"][0]["id"].as_str().map(str::to_owned) {
        learning["activeId"] = json!(active);
    }
    Ok(ContentSnapshot {
        library_id,
        revision,
        learning,
        library: tree(db)?,
    })
}
#[tauri::command]
pub fn content_detail(
    app: tauri::AppHandle,
    expected_library_id: String,
    kind: String,
    id: Option<String>,
    before: Option<i64>,
    cursor: Option<(i64, String)>,
) -> Result<Value> {
    let _guard = content_store::LOCK.lock().map_err(err)?;
    let dir = content_store::directory(&app)?;
    if library_id(&dir)? != expected_library_id {
        return Err("资料库已切换".into());
    }
    let db = open(&dir)?;
    let id = id.as_deref().unwrap_or_default();
    match kind.as_str() {
        "document" => node(&db, &dir, id)?.ok_or("文档已删除".into()),
        "history" => study_page(&db, cursor),
        "session" => {
            let start = first_seq(&db, id, before.unwrap_or(i64::MAX))?;
            let mut session = session(&db, id, start)?.ok_or("会话已删除")?;
            if let Some(end) = before {
                session["messages"]
                    .as_array_mut()
                    .ok_or("会话格式错误")?
                    .truncate((end as usize).saturating_sub(start));
            }
            session["startSeq"] = json!(start);
            Ok(session)
        }
        _ => Err("未知读取请求".into()),
    }
}
#[tauri::command]
pub fn reading_store(
    app: tauri::AppHandle,
    expected_library_id: String,
    requested: Option<String>,
    legacy: Option<Value>,
    next: Option<Value>,
    revision: Option<i64>,
) -> Result<Value> {
    let _lock = content_store::LOCK.lock().map_err(err)?;
    let dir = content_store::directory(&app)?;
    if library_id(&dir)? != expected_library_id {
        return Err("资料库已切换".into());
    }
    let mut db = open(&dir)?;
    if let Some(value) = next {
        let rev = save(
            &mut db,
            "reading",
            &value,
            Some(revision.ok_or("缺少快读版本")?),
        )?;
        return Ok(json!({"revision":rev}));
    }
    let (revision, value) = match load_view(&db, "reading", true, requested.as_deref())? {
        Some(pair) => pair,
        None => {
            let Some(value) = legacy else {
                return Ok(json!({"needsMigration":true}));
            };
            save(&mut db, "reading", &value, Some(0))?;
            load_view(&db, "reading", true, None)?.ok_or("迁移读取失败")?
        }
    };
    Ok(json!({"revision":revision,"store":value}))
}

pub fn library_id(dir: &Path) -> Result<String> {
    open(dir)?
        .query_row("SELECT id FROM library", [], |r| r.get(0))
        .map_err(err)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transactional_migration_preserves_versions_and_shares_bodies() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let file = dir.join("content.json");
        let study = json!({"sessions":[{"id":"s","files":[{"markdown":"hello"}]}],"activeId":"s"});
        let legacy = json!({"libraryId":"lib","revision":3,"library":[],"learning":study});
        content_store::atomic(&file, &legacy).unwrap();
        let mut snapshot = content_store::initialize(&dir, None, None).unwrap();
        assert_eq!(snapshot.learning, study);
        assert_eq!(
            serde_json::from_slice::<Value>(
                &std::fs::read(dir.join("content-before-conversations.json")).unwrap()
            )
            .unwrap(),
            legacy
        );
        let mut db = open(&dir).unwrap();
        let quick = json!({"version":1,"activeId":"q","sessions":[{"id":"q","turns":[{"document":{"markdown":"hello"}}]}]});
        save(&mut db, "reading", &quick, Some(0)).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM documents", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(
            save(
                &mut db,
                "reading",
                &json!({"sessions":[{"id":"x"},{"id":"x"}]}),
                Some(1)
            )
            .is_err()
        );
        assert!(save(&mut db, "reading", &quick, Some(0)).is_err());
        snapshot.learning["sessions"][0]["files"][0]["markdown"] = json!("changed");
        publish(&dir, &snapshot).unwrap();
        assert_eq!(
            content_store::read(&dir).unwrap().learning,
            snapshot.learning
        );
        assert_eq!(load(&db, "reading").unwrap().unwrap().1, quick);
        let mut summary = load_view(&db, "reading", true, Some("other"))
            .unwrap()
            .unwrap()
            .1;
        assert_eq!(summary["sessions"][0]["deferred"], true);
        summary["activeId"] = Value::Null;
        save(&mut db, "reading", &summary, Some(1)).unwrap();
        assert_eq!(
            load_view(&db, "reading", true, Some("q"))
                .unwrap()
                .unwrap()
                .1,
            quick
        );
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_migration_keeps_original() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let file = dir.join("content.json");
        let legacy = json!({"libraryId":"lib","revision":3,"library":[],"learning":{"sessions":[{"id":"a"},{"id":"a"}]}});
        content_store::atomic(&file, &legacy).unwrap();
        let original = std::fs::read(&file).unwrap();
        assert!(content_store::initialize(&dir, None, None).is_err());
        assert_eq!(original, std::fs::read(file).unwrap());
        assert_eq!(
            original,
            std::fs::read(dir.join("content-before-conversations.json")).unwrap()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
#[cfg(test)]
mod paging_tests {
    use super::*;
    #[test]
    fn partial_save_preserves_unloaded_messages_sessions_and_bodies() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let messages: Vec<_> = (0..45)
            .map(|i| json!({"id":i,"role":"user","text":"hello"}))
            .collect();
        let sessions:Vec<_>=(0..35).map(|i|json!({"id":i.to_string(),"title":"topic","updatedAt":10,"messages":messages,"files":[]})).collect();
        let mut snap = content_store::initialize(
            &dir,
            Some(
                json!([{"id":"a","kind":"doc","title":"A","content":"secret","markdown":"source"}]),
            ),
            Some(json!({"activeId":"1","sessions":sessions})),
        )
        .unwrap();
        let db = open(&dir).unwrap();
        let view = summary(&db).unwrap();
        assert!(!serde_json::to_string(&view).unwrap().contains("secret"));
        assert_eq!(view.learning["sessions"].as_array().unwrap().len(), 30);
        let cursor = serde_json::from_value(view.learning["cursor"].clone()).unwrap();
        assert_eq!(
            study_page(&db, Some(cursor)).unwrap()["sessions"]
                .as_array()
                .unwrap()
                .len(),
            5
        );
        let start = first_seq(&db, "1", i64::MAX).unwrap();
        assert_eq!(start, 25);
        let mut current = session(&db, "1", start).unwrap().unwrap();
        assert_eq!(current["messages"].as_array().unwrap().len(), 20);
        current["startSeq"] = json!(start);
        current["messages"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"new","role":"assistant","text":"added"}));
        snap.learning = json!({"sessions":[current],"activeId":"1"});
        publish_collection(&dir, &snap, Some("learning")).unwrap();
        assert_eq!(
            session(&db, "1", 0).unwrap().unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            46
        );
        assert_eq!(
            read(&dir).unwrap().learning["sessions"]
                .as_array()
                .unwrap()
                .len(),
            35
        );
        assert_eq!(node(&db, &dir, "a").unwrap().unwrap()["content"], "secret");
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
