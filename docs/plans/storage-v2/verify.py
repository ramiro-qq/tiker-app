"""Run with python3 verify.py using SQLite with FTS5 trigram. No user data."""
import sqlite3
from pathlib import Path

def open_schema(name):
    db = sqlite3.connect(':memory:')
    db.executescript(Path(__file__).with_name(name+'.sql').read_text())
    return db

lib = open_schema('library')
dev = open_schema('device')
idx = open_schema('search')
lib.execute("INSERT INTO sessions VALUES('s','study','1','title','ready',0,1,NULL,0,1)")
lib.execute("INSERT INTO bodies VALUES('h',1,x'61')")
lib.execute("INSERT INTO entries VALUES('s','e',1,'message','user',NULL,'h',NULL,1)")
lib.execute("INSERT INTO materials VALUES('s','m','e',0,'doc','ready','h',NULL,NULL)")
lib.commit()
lib.execute("DELETE FROM sessions WHERE sid='s'")
lib.commit()
for table in ['materials','entries']:
    assert not lib.execute('SELECT * FROM '+table).fetchall()
assert lib.execute('SELECT count(*) FROM bodies').fetchone()==(1,)
dev.execute("INSERT INTO clip_jobs(id,url,url_key,title,state,rev,available_at,created_at,updated_at) VALUES('j','u','u','t','queued',1,0,0,0)")
claim = "UPDATE clip_jobs SET state='extracting',rev=rev+1,lease_token=? WHERE id='j' AND state='queued' AND rev=1"
assert dev.execute(claim,('A',)).rowcount==1
assert dev.execute(claim,('B',)).rowcount==0
idx.execute("INSERT INTO items VALUES(1,'node','1',1,'资料库','存储优化','k')")
def hits(term):
    return idx.execute('SELECT rowid FROM terms WHERE terms MATCH ?', (term,)).fetchall()
assert hits('存储优')==[(1,)]
assert idx.execute("SELECT rowid FROM items WHERE instr(body,'优化')>0").fetchall()==[(1,)]
idx.execute("UPDATE items SET body='任务记录',rev=2 WHERE rowid=1")
assert not hits('存储优') and hits('任务记')
idx.execute('DELETE FROM items')
assert not hits('任务记')
for db in [lib,dev,idx]:
    assert db.execute('PRAGMA integrity_check').fetchall()==[('ok',)]
    assert not db.execute('PRAGMA foreign_key_check').fetchall()
print('OK',sqlite3.sqlite_version)
