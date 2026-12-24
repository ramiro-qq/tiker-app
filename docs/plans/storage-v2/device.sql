PRAGMA foreign_keys=ON;
BEGIN;
CREATE TABLE clip_jobs(id TEXT PRIMARY KEY NOT NULL,url TEXT NOT NULL,url_key TEXT NOT NULL,title TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('queued','extracting','review','failed','cancelled','archiving','archived')),
 rev INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,
 lease_token TEXT,lease_until INTEGER,error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
CREATE INDEX job_queue ON clip_jobs(available_at,created_at,id) WHERE state='queued';
CREATE INDEX job_lease ON clip_jobs(lease_until) WHERE state='extracting';
CREATE INDEX job_url ON clip_jobs(url_key,state);
CREATE INDEX job_feed ON clip_jobs(state,updated_at DESC,id);
CREATE TABLE job_data(job_id TEXT PRIMARY KEY NOT NULL REFERENCES clip_jobs ON DELETE CASCADE,
 requirements TEXT,summary TEXT,content TEXT,notes TEXT,category TEXT,tags_json TEXT,draft_json TEXT,metadata_version INTEGER,error_detail TEXT);
CREATE TABLE transfers(op_id TEXT PRIMARY KEY NOT NULL,job_id TEXT NOT NULL UNIQUE REFERENCES clip_jobs,
 target_library TEXT NOT NULL,target_instance TEXT NOT NULL,job_rev INTEGER NOT NULL,input_hash TEXT NOT NULL,
 state TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE grants(id TEXT PRIMARY KEY NOT NULL,path TEXT NOT NULL,name TEXT NOT NULL,revoked_at INTEGER);
CREATE TABLE view_state(instance TEXT NOT NULL,scope TEXT NOT NULL,key TEXT NOT NULL,value_json TEXT NOT NULL,PRIMARY KEY(instance,scope,key));
CREATE TABLE imports(source_key TEXT PRIMARY KEY NOT NULL,digest TEXT NOT NULL,target TEXT NOT NULL,completed_at INTEGER NOT NULL);
PRAGMA user_version=1;
COMMIT;
