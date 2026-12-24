BEGIN;
CREATE TABLE cursor(singleton INTEGER PRIMARY KEY CHECK(singleton=1),library_id TEXT NOT NULL,last_seq INTEGER NOT NULL,extractor_version INTEGER NOT NULL);
CREATE TABLE items(rowid INTEGER PRIMARY KEY,kind TEXT NOT NULL,entity_id TEXT NOT NULL,rev INTEGER NOT NULL,
 title TEXT NOT NULL,body TEXT NOT NULL,dedupe_key TEXT NOT NULL,UNIQUE(kind,entity_id));
CREATE VIRTUAL TABLE terms USING fts5(title,body,content='items',content_rowid='rowid',tokenize='trigram');
CREATE TRIGGER ai AFTER INSERT ON items BEGIN
 INSERT INTO terms(rowid,title,body) VALUES(new.rowid,new.title,new.body);
END;
CREATE TRIGGER ad AFTER DELETE ON items BEGIN
 INSERT INTO terms(terms,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
END;
CREATE TRIGGER au AFTER UPDATE ON items BEGIN
 INSERT INTO terms(terms,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
 INSERT INTO terms(rowid,title,body) VALUES(new.rowid,new.title,new.body);
END;
PRAGMA user_version=1;
COMMIT;
