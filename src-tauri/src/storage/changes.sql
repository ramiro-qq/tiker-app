CREATE INDEX IF NOT EXISTS study_recent ON sessions(json_extract(data,'$.updatedAt') DESC,id DESC) WHERE scene='study' AND json_extract(data,'$.deletedAt') IS NULL;
CREATE INDEX IF NOT EXISTS study_turns ON entries(session,seq DESC) WHERE scene='study' AND json_extract(data,'$.role')='user';
CREATE TABLE IF NOT EXISTS search_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,id TEXT NOT NULL,UNIQUE(kind,id));
CREATE TRIGGER IF NOT EXISTS node_added AFTER INSERT ON nodes BEGIN
 INSERT OR REPLACE INTO search_changes(kind,id) VALUES('documents',new.id);
END;
CREATE TRIGGER IF NOT EXISTS node_edited AFTER UPDATE ON nodes
 WHEN old.title IS NOT new.title OR old.kind IS NOT new.kind OR old.body_hash IS NOT new.body_hash OR json_extract(old.data,'$.tags') IS NOT json_extract(new.data,'$.tags')
 BEGIN
 INSERT INTO search_changes(kind,id) VALUES('documents',new.id) ON CONFLICT(kind,id) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS node_removed AFTER DELETE ON nodes BEGIN
 INSERT OR REPLACE INTO search_changes(kind,id) VALUES('documents',old.id);
END;
CREATE TRIGGER IF NOT EXISTS clip_added AFTER INSERT ON clips BEGIN
 INSERT OR REPLACE INTO search_changes(kind,id) VALUES('clips',new.id);
END;
CREATE TRIGGER IF NOT EXISTS clip_edited AFTER UPDATE OF data ON clips WHEN old.data<>new.data BEGIN
 INSERT INTO search_changes(kind,id) VALUES('clips',new.id) ON CONFLICT(kind,id) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS clip_removed AFTER DELETE ON clips BEGIN
 INSERT OR REPLACE INTO search_changes(kind,id) VALUES('clips',old.id);
END;
INSERT OR REPLACE INTO search_changes(kind,id) SELECT 'documents',id FROM nodes;
INSERT OR REPLACE INTO search_changes(kind,id) SELECT 'clips',id FROM clips;
CREATE TABLE IF NOT EXISTS released_bodies(hash TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS drop_reference AFTER DELETE ON refs BEGIN
 INSERT OR IGNORE INTO released_bodies VALUES(old.hash);
END;
CREATE TRIGGER IF NOT EXISTS replace_body AFTER UPDATE OF body_hash ON nodes WHEN old.body_hash IS NOT NULL AND old.body_hash IS NOT new.body_hash BEGIN
 INSERT OR IGNORE INTO released_bodies VALUES(old.body_hash);
END;
CREATE TRIGGER IF NOT EXISTS drop_body AFTER DELETE ON nodes WHEN old.body_hash IS NOT NULL BEGIN
 INSERT OR IGNORE INTO released_bodies VALUES(old.body_hash);
END;
