use crate::storage::{err, library, search, search_dir};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;
type Result<T> = std::result::Result<T, String>;
static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn extract(kind: &str, raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    if kind == "mindmap" || kind == "whiteboard" {
        let data: Value = serde_json::from_str(
            raw.trim_start_matches("mindmap:")
                .trim_start_matches("excalidraw:"),
        )
        .unwrap_or_default();
        let mut parts = vec![];
        if kind == "mindmap" {
            let mut stack = vec![&data["root"]];
            while let Some(node) = stack.pop() {
                if let Some(text) = node["data"]["text"].as_str() {
                    parts.push(text);
                }
                if let Some(children) = node["children"].as_array() {
                    stack.extend(children.iter().rev());
                }
            }
        } else if let Some(elements) = data["elements"].as_array() {
            for el in elements {
                if el["type"] == "text"
                    && let Some(text) = el["text"].as_str()
                {
                    parts.push(text)
                }
            }
        }
        return parts.join("\n");
    }
    if !raw.contains(['<', '&']) {
        return raw.split_whitespace().collect::<Vec<_>>().join(" ");
    }
    let doc = scraper::Html::parse_fragment(raw);
    doc.tree
        .nodes()
        .filter(|n| {
            !n.ancestors().any(|p| {
                p.value()
                    .as_element()
                    .is_some_and(|e| matches!(e.name(), "script" | "style"))
            })
        })
        .filter_map(|n| n.value().as_text())
        .flat_map(|t| t.split_whitespace())
        .collect::<Vec<_>>()
        .join(" ")
}

fn project(src: &Connection, idx: &Connection, kind: &str, id: &str) -> Result<()> {
    let sql = if kind == "documents" {
        "SELECT title,kind,coalesce(markdown,''),coalesce(json_extract(data,'$.tags'),'[]') FROM nodes LEFT JOIN documents ON body_hash=hash WHERE id=? AND kind<>'folder'"
    } else {
        "SELECT json_extract(data,'$.title'),'clip',coalesce(json_extract(data,'$.summary'),''),coalesce(json_extract(data,'$.tags'),'[]') FROM clips WHERE id=?"
    };
    let projection = src
        .prepare_cached(sql)
        .map_err(err)?
        .query_row([id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .optional()
        .map_err(err)?;
    let Some((title, format, raw, tags)) = projection else {
        idx.execute(
            "DELETE FROM items WHERE kind=? AND entity_id=?",
            params![kind, id],
        )
        .map_err(err)?;
        return Ok(());
    };
    let body = extract(&format, &raw);
    let t = title.to_lowercase();
    let b = body.to_lowercase();
    let key = if b.trim().is_empty() {
        format!("{kind}:{id}")
    } else {
        crate::content_store::source_fingerprint(format!("{}\n{}", t.trim(), b.trim()).as_bytes())
    };
    let row:i64=idx.prepare_cached("INSERT INTO items(kind,entity_id,title,body) VALUES(?,?,?,?) ON CONFLICT(kind,entity_id) DO UPDATE SET title=excluded.title,body=excluded.body RETURNING rowid").map_err(err)?.query_row(params![kind,id,t,b],|r|r.get(0)).map_err(err)?;
    idx.prepare_cached("INSERT OR REPLACE INTO previews VALUES(?,?,?,?,?)")
        .map_err(err)?
        .execute(params![row, title, body, tags, key])
        .map_err(err)?;
    Ok(())
}

// Each source keeps only its latest sequence. Cache commits include the high-water mark.
fn sync(src: &Connection, idx: &mut Connection, library_id: &str) -> Result<()> {
    let high: i64 = src
        .query_row("SELECT coalesce(max(seq),0) FROM search_changes", [], |r| {
            r.get(0)
        })
        .map_err(err)?;
    let mut last = idx
        .query_row(
            "SELECT seq FROM progress WHERE library_id=?",
            [library_id],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map_err(err)?
        .unwrap_or(-1);
    if last < 0 || last > high {
        let tx = idx.transaction().map_err(err)?;
        tx.execute_batch("DELETE FROM items; DELETE FROM progress;")
            .map_err(err)?;
        tx.execute("INSERT INTO progress VALUES(1,?,0)", [library_id])
            .map_err(err)?;
        tx.commit().map_err(err)?;
        last = 0;
    }
    while last < high {
        let mut stmt=src.prepare("SELECT seq,kind,id FROM search_changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT 128").map_err(err)?;
        let mut rows = stmt.query(params![last, high]).map_err(err)?;
        let tx = idx.transaction().map_err(err)?;
        while let Some(r) = rows.next().map_err(err)? {
            last = r.get(0).map_err(err)?;
            project(
                src,
                &tx,
                &r.get::<_, String>(1).map_err(err)?,
                &r.get::<_, String>(2).map_err(err)?,
            )?;
        }
        tx.execute("UPDATE progress SET seq=?", [last])
            .map_err(err)?;
        tx.commit().map_err(err)?;
    }
    Ok(())
}

fn page(idx: &Connection, query: &str, source: &str, page: usize) -> Result<Value> {
    let q = query.trim().to_lowercase();
    let trigram = q.chars().count() >= 3 && !q.contains('\0');
    let filter = if trigram {
        "AND rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?2)"
    } else {
        "AND ?2 IS NOT NULL"
    };
    let phrase = format!("\"{}\"", q.replace('"', "\"\""));
    idx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS hits(item INTEGER PRIMARY KEY,kind TEXT,score INTEGER); DELETE FROM hits;").map_err(err)?;
    idx.execute(&format!("INSERT INTO hits SELECT item,kind,score FROM (
 SELECT item,kind,score,row_number() OVER(PARTITION BY dedupe ORDER BY kind='documents' DESC,item) AS priority FROM (
 SELECT rowid AS key,kind,CASE WHEN title=?1 THEN 100 WHEN instr(title,?1)>0 THEN 50 ELSE 10 END AS score FROM items
 WHERE (instr(title,?1)>0 OR instr(body,?1)>0) {filter}) JOIN previews ON item=key) WHERE priority=1"),params![q,phrase]).map_err(err)?;
    let count = |kind: &str| {
        idx.query_row("SELECT count(*) FROM hits WHERE kind=?", [kind], |r| {
            r.get::<_, usize>(0)
        })
        .map_err(err)
    };
    let docs = count("documents")?;
    let clips = count("clips")?;
    let total = if source == "documents" { docs } else { clips };
    let current = page.clamp(1, total.div_ceil(5).max(1));
    let mut stmt=idx.prepare("SELECT entity_id,original_title,substr(original_body,max(instr(body,?1)-35,1),180),tags,score FROM (SELECT * FROM hits WHERE kind=?2 ORDER BY score DESC,item LIMIT 5 OFFSET ?3) h JOIN items ON items.rowid=h.item JOIN previews p ON p.item=h.item ORDER BY score DESC,h.item").map_err(err)?;
    let mut rows = stmt
        .query(params![q, source, (current - 1) * 5])
        .map_err(err)?;
    let mut values = vec![];
    while let Some(row) = rows.next().map_err(err)? {
        let tags: Value =
            serde_json::from_str(&row.get::<_, String>(3).map_err(err)?).map_err(err)?;
        values.push(json!({"source":source,"id":row.get::<_,String>(0).map_err(err)?,"title":row.get::<_,String>(1).map_err(err)?,"body":row.get::<_,String>(2).map_err(err)?,"tags":tags,"score":row.get::<_,i64>(4).map_err(err)?,"html":"","location":""}));
    }
    Ok(json!({"rows":values,"documents":docs,"clips":clips,"page":current}))
}
fn run(
    app: &tauri::AppHandle,
    dir: &Path,
    request: Option<(String, String, String, usize)>,
) -> Result<Value> {
    let _lock = SERIAL.lock().map_err(err)?;
    let mut db = library(dir)?;
    let src = db.transaction().map_err(err)?;
    let id: String = src
        .query_row("SELECT id FROM library", [], |r| r.get(0))
        .map_err(err)?;
    if request.as_ref().is_some_and(|r| r.0 != id) {
        return Err("资料库已切换".into());
    }
    let mut cache = search(&search_dir(app, dir)?)?;
    sync(&src, &mut cache, &id)?;
    drop(src);
    if let Some((_, query, source, num)) = request {
        page(&cache, &query, &source, num)
    } else {
        Ok(Value::Null)
    }
}
pub fn schedule(app: &tauri::AppHandle, dir: &Path) {
    let app = app.clone();
    let dir = dir.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = run(&app, &dir, None) {
            eprintln!("索引维护失败：{e}")
        }
    });
}
#[tauri::command]
pub async fn search_index(
    app: tauri::AppHandle,
    expected_library_id: String,
    query: String,
    source: String,
    page: usize,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        run(
            &app,
            &crate::content_store::directory(&app)?,
            Some((expected_library_id, query, source, page)),
        )
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn incremental_search_survives_deletes_restart_and_rebuild() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let nodes:Vec<_>=(0..8).map(|n|json!({"id":n.to_string(),"title":format!("资料{n}"),"kind":"doc","content":"<p>全文搜索</p>","tags":["测试"]})).collect();
        let mut snap = crate::content_store::initialize(&root, Some(json!(nodes)), None).unwrap();
        let src = library(&root).unwrap();
        let mut idx = search(&root).unwrap();
        sync(&src, &mut idx, &snap.library_id).unwrap();
        let hit = page(&idx, "文搜索", "documents", 2).unwrap();
        assert_eq!(hit["documents"], 8);
        assert_eq!(hit["rows"].as_array().unwrap().len(), 3);
        assert_eq!(page(&idx, "全文", "documents", 1).unwrap()["documents"], 8);
        let count = idx.total_changes();
        sync(&src, &mut idx, &snap.library_id).unwrap();
        assert_eq!(idx.total_changes(), count);
        snap.library.pop();
        snap.library[0]["content"] = json!("修改过");
        crate::conversations::publish(&root, &snap).unwrap();
        src.execute(
            "INSERT INTO clips VALUES('a',0,'已归档',1,'u',?)",
            [json!({"title":"你好","summary":"全文搜索","tags":[]}).to_string()],
        )
        .unwrap();
        sync(&src, &mut idx, &snap.library_id).unwrap();
        assert_eq!(page(&idx, "搜索", "documents", 1).unwrap()["documents"], 6);
        assert_eq!(page(&idx, "全文搜索", "clips", 1).unwrap()["clips"], 1);
        drop(idx);
        std::fs::remove_file(root.join("search.sqlite")).unwrap();
        let mut idx = search(&root).unwrap();
        sync(&src, &mut idx, &snap.library_id).unwrap();
        assert_eq!(
            page(&idx, "修改过", "documents", 1).unwrap()["documents"],
            1
        );
        assert_eq!(
            extract("mindmap", r#"mindmap:{"root":{"data":{"text":"主题"}}}"#),
            "主题"
        );
        assert_eq!(
            extract(
                "whiteboard",
                r#"excalidraw:{"elements":[{"type":"text","text":"白板"}]}"#
            ),
            "白板"
        );
        drop((src, idx));
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod volume {
    use super::*;
    use crate::{content_store as store, conversations as history};
    use std::time::Instant;
    #[test]
    fn save_metadata_body_and_delete_preserves_other_nodes() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let snap=store::initialize(&root,Some(json!([{"id":"a","kind":"doc","title":"A","content":"before","markdown":"text"},{"id":"b","kind":"doc","title":"B","content":"keep"}])),None).unwrap();
        let db = library(&root).unwrap();
        let patch = |before: Value, after: Value, order: Vec<String>| {
            store::save_patch(
                &root,
                "library".into(),
                snap.library_id.clone(),
                order,
                before,
                after,
            )
            .unwrap()
        };
        let mut a = history::tree(&db).unwrap()[0].clone();
        let base = a.clone();
        a["title"] = json!("new");
        patch(json!([base]), json!([a]), vec![]);
        let full = history::node(&db, &root, "a").unwrap().unwrap();
        assert_eq!(full["markdown"], "text");
        assert_eq!(full["content"], "before");
        assert_eq!(full["title"], "new");
        let mut next = full.clone();
        next["content"] = json!("after");
        let reply = patch(json!([full]), json!([next]), vec![]);
        let rows = reply["nodes"].clone();
        assert_eq!(rows[0]["content"], "after");
        patch(rows.clone(), json!([]), vec!["b".into()]);
        assert!(history::node(&db, &root, "a").unwrap().is_none());
        patch(json!([]), rows, vec!["a".into(), "b".into()]);
        assert_eq!(
            history::node(&db, &root, "b").unwrap().unwrap()["content"],
            "keep"
        );
        assert_eq!(
            history::node(&db, &root, "a").unwrap().unwrap()["content"],
            "after"
        );
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    #[ignore = "manual isolated storage benchmark"]
    fn storage_volume() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let snap = store::initialize(&root, None, None).unwrap();
        let mut src = library(&root).unwrap();
        let tx = src.transaction().unwrap();
        for n in 0..10000 {
            let title = format!("文章{n}");
            let data = json!({"id":n.to_string(),"kind":"doc","title":title,"favorite":false,"parentId":null,"visitedAt":0,"updatedAt":0,"tags":[]});
            let text = format!("文档内容 {} {n}", "sample ".repeat(140));
            let hash = store::source_fingerprint(text.as_bytes());
            tx.prepare_cached("INSERT INTO documents VALUES(?,?)")
                .unwrap()
                .execute(params![hash, text])
                .unwrap();
            tx.prepare_cached("INSERT INTO nodes VALUES(?,NULL,'doc',?,?,?,?,NULL)")
                .unwrap()
                .execute(params![n.to_string(), title, n, data.to_string(), hash])
                .unwrap();
        }
        for n in 0..50000 {
            tx.prepare_cached("INSERT INTO clips VALUES(?,?,'已归档',1,'u',?)")
                .unwrap()
                .execute(params![
                    n.to_string(),
                    n,
                    json!({"title":format!("收藏{n}"),"summary":format!("网页简介 {n}")})
                        .to_string()
                ])
                .unwrap();
        }
        for n in 0..1000 {
            tx.prepare_cached("INSERT INTO sessions VALUES('study',?,?,?,'d')")
                .unwrap()
                .execute(params![
                    n.to_string(),
                    n,
                    json!({"id":n.to_string(),"title":"会话","updatedAt":n,"messages":[]})
                        .to_string()
                ])
                .unwrap();
            for i in 0..100 {
                tx.prepare_cached("INSERT INTO entries VALUES('study',?,?,?)")
                    .unwrap()
                    .execute(params![
                        n.to_string(),
                        i,
                        json!({"role":"user","text":"测试消息"}).to_string()
                    ])
                    .unwrap();
            }
        }
        tx.commit().unwrap();
        let mut idx = search(&root).unwrap();
        let start = Instant::now();
        sync(&src, &mut idx, &snap.library_id).unwrap();
        eprintln!("build {:?}", start.elapsed());
        let mut times = vec![vec![]; 5];
        for i in 0..30 {
            let start = Instant::now();
            let view = history::summary(&src).unwrap();
            let size = serde_json::to_vec(&store::encode_overview(view, true).unwrap())
                .unwrap()
                .len();
            times[0].push(start.elapsed());
            if i == 0 {
                eprintln!("summary bytes {size}");
            }
            let start = Instant::now();
            let doc = history::node(&src, &root, "123").unwrap().unwrap();
            times[1].push(start.elapsed());
            let mut edit = doc.clone();
            edit["content"] = json!(format!("修改内容{i}"));
            let start = Instant::now();
            store::save_patch(
                &root,
                "library".into(),
                snap.library_id.clone(),
                vec![],
                json!([doc]),
                json!([edit]),
            )
            .unwrap();
            times[2].push(start.elapsed());
            sync(&src, &mut idx, &snap.library_id).unwrap();
            for (j, q) in ["网页简介 111", "文档"].iter().enumerate() {
                let start = Instant::now();
                let hit = page(&idx, q, "documents", 1).unwrap();
                assert!(hit["documents"].as_u64().unwrap() + hit["clips"].as_u64().unwrap() > 0);
                times[j + 3].push(start.elapsed());
            }
        }
        for (name, mut series) in ["summary", "detail", "save", "search", "short"]
            .iter()
            .zip(times)
        {
            series.sort();
            eprintln!("{name} p50 {:?} p95 {:?}", series[14], series[28]);
        }
        drop((src, idx));
        std::fs::remove_dir_all(root).unwrap();
    }
}
