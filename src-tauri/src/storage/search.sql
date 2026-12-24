CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY, library_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS items(rowid INTEGER PRIMARY KEY,kind TEXT NOT NULL,entity_id TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(kind,entity_id));
CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(title,body,content='items',content_rowid='rowid',tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS ai AFTER INSERT ON items BEGIN
 INSERT INTO terms(rowid,title,body) VALUES(new.rowid,new.title,new.body);
END;
CREATE TRIGGER IF NOT EXISTS ad AFTER DELETE ON items BEGIN
 INSERT INTO terms(terms,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
END;
CREATE TRIGGER IF NOT EXISTS au AFTER UPDATE ON items BEGIN
 INSERT INTO terms(terms,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
 INSERT INTO terms(rowid,title,body) VALUES(new.rowid,new.title,new.body);
END;
