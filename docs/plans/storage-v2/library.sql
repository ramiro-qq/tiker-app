-- Design prototype. New empty library only. All timestamps UTC milliseconds.
PRAGMA foreign_keys=ON;
BEGIN;
CREATE TABLE library(singleton INTEGER PRIMARY KEY CHECK(singleton=1), library_id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE bodies(hash TEXT PRIMARY KEY NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>=0), content BLOB NOT NULL CHECK(length(content)=bytes));
CREATE TABLE objects(hash TEXT PRIMARY KEY NOT NULL, bytes INTEGER NOT NULL, mime TEXT, created_at INTEGER NOT NULL);
CREATE TABLE nodes(
 id TEXT PRIMARY KEY NOT NULL, parent_id TEXT REFERENCES nodes DEFERRABLE INITIALLY DEFERRED,
 kind TEXT NOT NULL, title TEXT NOT NULL, position INTEGER NOT NULL, favorite INTEGER NOT NULL DEFAULT 0,
 updated_at INTEGER NOT NULL, visited_at INTEGER, deleted_at INTEGER, rev INTEGER NOT NULL DEFAULT 1,
 CHECK(parent_id IS NULL OR parent_id<>id));
CREATE INDEX children ON nodes(parent_id,position,id) WHERE deleted_at IS NULL;
CREATE INDEX favorites ON nodes(updated_at DESC,id) WHERE favorite=1 AND deleted_at IS NULL;
CREATE INDEX recent ON nodes(visited_at DESC,id) WHERE deleted_at IS NULL;
CREATE TABLE node_data(node_id TEXT PRIMARY KEY NOT NULL REFERENCES nodes ON DELETE CASCADE,
 format TEXT NOT NULL, body_hash TEXT REFERENCES bodies, markdown_hash TEXT REFERENCES bodies,
 source_path TEXT, source_fingerprint TEXT, grant_id TEXT, source_revision TEXT, extra_json TEXT);
CREATE INDEX node_body ON node_data(body_hash);
CREATE INDEX node_md ON node_data(markdown_hash);
CREATE TABLE attachments(node_id TEXT NOT NULL REFERENCES nodes ON DELETE CASCADE, slot TEXT NOT NULL,
 object_hash TEXT NOT NULL REFERENCES objects, name TEXT, PRIMARY KEY(node_id,slot));
CREATE INDEX attachment_object ON attachments(object_hash);
CREATE TABLE categories(id TEXT PRIMARY KEY NOT NULL,name TEXT UNIQUE NOT NULL,position INTEGER NOT NULL);
CREATE TABLE clips(id TEXT PRIMARY KEY NOT NULL, url TEXT NOT NULL,url_key TEXT NOT NULL,title TEXT NOT NULL,
 category_id TEXT REFERENCES categories,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
 rev INTEGER NOT NULL,deleted_at INTEGER, summary_hash TEXT REFERENCES bodies,content_hash TEXT REFERENCES bodies,
 notes_hash TEXT REFERENCES bodies,extra_json TEXT);
CREATE INDEX clip_url ON clips(url_key) WHERE deleted_at IS NULL;
CREATE INDEX clip_feed ON clips(updated_at DESC,id) WHERE deleted_at IS NULL;
CREATE INDEX category_feed ON clips(category_id,updated_at DESC,id) WHERE deleted_at IS NULL;
CREATE TABLE tags(id TEXT PRIMARY KEY NOT NULL,name TEXT UNIQUE NOT NULL);
CREATE TABLE node_tags(node_id TEXT NOT NULL REFERENCES nodes ON DELETE CASCADE,tag_id TEXT NOT NULL REFERENCES tags,position INTEGER NOT NULL,PRIMARY KEY(node_id,tag_id));
CREATE INDEX tagged_nodes ON node_tags(tag_id,node_id);
CREATE TABLE clip_tags(clip_id TEXT NOT NULL REFERENCES clips ON DELETE CASCADE,tag_id TEXT NOT NULL REFERENCES tags,position INTEGER NOT NULL,PRIMARY KEY(clip_id,tag_id));
CREATE INDEX tagged_clips ON clip_tags(tag_id,clip_id);
CREATE TABLE sessions(sid TEXT PRIMARY KEY NOT NULL,scene TEXT NOT NULL,legacy_id TEXT NOT NULL,title TEXT NOT NULL,
 status TEXT NOT NULL,created_at INTEGER,updated_at INTEGER NOT NULL,deleted_at INTEGER,position INTEGER NOT NULL,
 rev INTEGER NOT NULL, UNIQUE(scene,legacy_id));
CREATE INDEX history ON sessions(scene,updated_at DESC,sid DESC) WHERE deleted_at IS NULL;
CREATE TABLE session_state(sid TEXT PRIMARY KEY NOT NULL REFERENCES sessions ON DELETE CASCADE,selected_id TEXT,state_json TEXT NOT NULL);
CREATE TABLE entries(sid TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,id TEXT NOT NULL,
 seq INTEGER NOT NULL,kind TEXT NOT NULL,role TEXT,status TEXT,body_hash TEXT REFERENCES bodies,
 detail_json TEXT,rev INTEGER NOT NULL,PRIMARY KEY(sid,id), UNIQUE(sid,seq));
CREATE INDEX entry_body ON entries(body_hash);
CREATE TABLE materials(sid TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,id TEXT NOT NULL,entry_id TEXT,
 position INTEGER NOT NULL,title TEXT NOT NULL,status TEXT,body_hash TEXT REFERENCES bodies,
 node_id TEXT REFERENCES nodes ON DELETE SET NULL,meta_json TEXT,PRIMARY KEY(sid,id),
 FOREIGN KEY(sid,entry_id) REFERENCES entries(sid,id) DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX material_body ON materials(body_hash);
CREATE INDEX material_list ON materials(sid,position);
CREATE TABLE sources(sid TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,seq INTEGER NOT NULL,url TEXT,
 evidence_hash TEXT REFERENCES objects,meta_json TEXT NOT NULL,PRIMARY KEY(sid,seq));
CREATE INDEX source_object ON sources(evidence_hash);
CREATE TABLE runs(id TEXT PRIMARY KEY NOT NULL,sid TEXT NOT NULL REFERENCES sessions,kind TEXT NOT NULL,
 state TEXT NOT NULL,attempt INTEGER NOT NULL,updated_at INTEGER NOT NULL,rev INTEGER NOT NULL,summary_json TEXT);
CREATE INDEX run_state ON runs(state,updated_at);
CREATE TABLE receipts(op_id TEXT PRIMARY KEY NOT NULL,kind TEXT NOT NULL,input_hash TEXT NOT NULL,result_json TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE file_ops(id TEXT PRIMARY KEY NOT NULL,node_id TEXT REFERENCES nodes,relative_path TEXT NOT NULL,
 old_hash TEXT,new_hash TEXT NOT NULL REFERENCES bodies,state TEXT NOT NULL,expected_rev INTEGER NOT NULL);
CREATE UNIQUE INDEX pending_path ON file_ops(relative_path) WHERE state='pending';
CREATE TABLE changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,entity_id TEXT NOT NULL,action TEXT NOT NULL);
CREATE TABLE drafts(kind TEXT NOT NULL,entity_id TEXT NOT NULL,window_id TEXT NOT NULL,
 base_rev INTEGER NOT NULL,body_hash TEXT NOT NULL REFERENCES bodies,updated_at INTEGER NOT NULL,PRIMARY KEY(kind,entity_id,window_id));
PRAGMA user_version=1;
COMMIT;
