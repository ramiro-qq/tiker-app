// Only the desktop process writes these stores. Agent checkpoints stay in the sidecar.
use rusqlite::Connection;
use std::path::Path;
use tauri::Manager;

pub fn err(e: impl std::fmt::Display) -> String {
    format!("存储失败：{e}")
}
pub fn connect(dir: &Path, name: &str, schema: &str) -> Result<Connection, String> {
    std::fs::create_dir_all(dir).map_err(err)?;
    if dir.is_symlink()
        || ["", "-wal", "-shm", "-journal"]
            .iter()
            .any(|suffix| dir.join(format!("{name}{suffix}")).is_symlink())
    {
        return Err("数据库路径不能是符号链接".into());
    }
    let db = Connection::open_with_flags(
        dir.canonicalize().map_err(err)?.join(name),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
            | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(err)?;
    db.execute_batch("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-4096;").map_err(err)?;
    match db
        .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
        .map_err(err)?
    {
        0 => db
            .execute_batch(&format!(
                "BEGIN IMMEDIATE; {schema} PRAGMA user_version=1; COMMIT;"
            ))
            .map_err(err)?,
        1 => (),
        2 if name != "device.sqlite" => (),
        _ => return Err("数据库版本不支持，请升级应用".into()),
    }
    let migration = match name {
        "library.sqlite" => Some(include_str!("storage/changes.sql")),
        "search.sqlite" => Some(include_str!("storage/projection.sql")),
        _ => None,
    };
    if let Some(migration) = migration
        && db
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .map_err(err)?
            == 1
    {
        db.execute_batch("BEGIN IMMEDIATE").map_err(err)?;
        if db
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .map_err(err)?
            == 1
        {
            db.execute_batch(migration).map_err(err)?;
            db.execute_batch("PRAGMA user_version=2").map_err(err)?;
        }
        db.execute_batch("COMMIT").map_err(err)?;
    }
    Ok(db)
}
pub fn device(app: &tauri::AppHandle) -> Result<Connection, String> {
    connect(
        &app.path().app_data_dir().map_err(err)?,
        "device.sqlite",
        include_str!("storage/device.sql"),
    )
}
pub fn library(dir: &Path) -> Result<Connection, String> {
    connect(dir, "library.sqlite", include_str!("storage/library.sql"))
}
pub fn search(dir: &Path) -> Result<Connection, String> {
    connect(dir, "search.sqlite", include_str!("storage/search.sql"))
}
pub fn search_dir(app: &tauri::AppHandle, dir: &Path) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(err)?
        .join(crate::content_store::source_fingerprint(
            dir.as_os_str().as_encoded_bytes(),
        )))
}
#[cfg(test)]
fn matches(db: &Connection, query: &str) -> Result<Vec<(String, String)>, String> {
    let mut sql =
        "SELECT kind,entity_id FROM items WHERE (instr(title,?1)>0 OR instr(body,?1)>0)".to_owned();
    let mut args = vec![query.to_owned()];
    if query.chars().count() >= 3 && !query.contains('\0') {
        sql.push_str(" AND rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?2)");
        args.push(format!("\"{}\"", query.replace('"', "\"\"")));
    }
    db.prepare(&sql)
        .map_err(err)?
        .query_map(rusqlite::params_from_iter(args), |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn index_uses_bundled_trigram_and_short_substrings() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let db = search(&root).unwrap();
        db.execute(
            "INSERT INTO items VALUES(1,'documents','a','测试','文档存储优化')",
            [],
        )
        .unwrap();
        for q in ["文", "文档", "存储优化"] {
            assert_eq!(matches(&db, q).unwrap().len(), 1);
        }
        db.execute("UPDATE items SET body='任务历史'", []).unwrap();
        assert!(matches(&db, "存储优化").unwrap().is_empty());
        assert_eq!(matches(&db, "任务历史").unwrap().len(), 1);
        db.execute("DELETE FROM items", []).unwrap();
        assert!(matches(&db, "任务历史").unwrap().is_empty());
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn shared_content_and_workbook_survive_reopen_and_rollback() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut snapshot = crate::content_store::initialize(
            &root,
            Some(json!([
 {"id":"a","kind":"doc","content":"same"},
 {"id":"b","kind":"doc","content":"same"},
 {"id":"c","kind":"table","content":"xlsx:YWJj"},
 {"id":"d","kind":"table","content":"xlsx:YWJj"}])),
            None,
        )
        .unwrap();
        let db = library(&root).unwrap();
        for table in ["documents", "objects"] {
            assert_eq!(
                db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
        }
        let expected = snapshot.library.clone();
        snapshot.library[0]["content"] = json!("replacement");
        snapshot.learning = json!({"sessions":[{"id":"a"},{"id":"a"}]});
        assert!(crate::conversations::publish(&root, &snapshot).is_err());
        assert_eq!(crate::content_store::read(&root).unwrap().library, expected);
        assert!(!root.join("content.json").exists());
        assert!(
            db.query_row("PRAGMA foreign_key_check", [], |_| Ok(()))
                .is_err()
        );
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
}
