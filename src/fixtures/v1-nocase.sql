-- Database created with version 0.1.0 before the NOCASE trigger fix.
BEGIN TRANSACTION;
CREATE TABLE _h_blobs (log INTEGER NOT NULL, col TEXT NOT NULL, side INTEGER NOT NULL, value BLOB NOT NULL,
            PRIMARY KEY (log, col, side)) WITHOUT ROWID;
CREATE TABLE _h_log (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER, tbl TEXT NOT NULL, op TEXT NOT NULL,
            pk TEXT NOT NULL, grade INTEGER NOT NULL, changes TEXT NOT NULL);
CREATE TABLE _h_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
INSERT INTO "_h_meta" VALUES('floor','1');
INSERT INTO "_h_meta" VALUES('format','1');
INSERT INTO "_h_meta" VALUES('head','1');
INSERT INTO "_h_meta" VALUES('schema','1');
CREATE TABLE _h_replay_triggers (name TEXT PRIMARY KEY);
CREATE TABLE _h_savepoints (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE _h_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER, recording INTEGER NOT NULL);
INSERT INTO "_h_state" VALUES(1,NULL,1);
CREATE TABLE _h_tables (tbl TEXT PRIMARY KEY, pk TEXT NOT NULL, cols TEXT NOT NULL, grades TEXT NOT NULL);
INSERT INTO "_h_tables" VALUES('docs','["title"]','["title"]','{}');
CREATE TABLE _h_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER NOT NULL, at INTEGER NOT NULL,
            kind TEXT NOT NULL, merged INTEGER NOT NULL DEFAULT 0, label TEXT, redo INTEGER);
INSERT INTO "_h_versions" VALUES(1,0,1796112493961,'migration',0,NULL,NULL);
CREATE TABLE docs(title TEXT PRIMARY KEY COLLATE NOCASE);
INSERT INTO "docs" VALUES('draft');
CREATE INDEX _h_versions_parent ON _h_versions (parent);
CREATE INDEX _h_log_version ON _h_log (version);
CREATE TRIGGER "_h_docs_i" AFTER INSERT ON "docs" WHEN (SELECT recording FROM _h_state) BEGIN
            INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES ((SELECT version FROM _h_state), 'docs', 'i', json_array(CASE WHEN typeof(new."title") = 'blob' THEN json_object('$b', hex(new."title")) ELSE new."title" END), 1,
                json_object('title', json_array(NULL, CASE WHEN typeof(new."title") = 'blob' THEN json_object('$b', 1) ELSE new."title" END)));
            INSERT INTO _h_blobs SELECT last_insert_rowid(), c, s, v FROM (SELECT 'title' AS c, 1 AS s, new."title" AS v) WHERE typeof(v) = 'blob';
        END;
CREATE TRIGGER "_h_docs_u" AFTER UPDATE ON "docs" WHEN (SELECT recording FROM _h_state) AND ((old."title" IS NOT new."title" OR typeof(old."title") <> typeof(new."title"))) BEGIN
            INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES ((SELECT version FROM _h_state), 'docs', 'u', json_array(CASE WHEN typeof(old."title") = 'blob' THEN json_object('$b', hex(old."title")) ELSE old."title" END),
                max(0, CASE WHEN (old."title" IS NOT new."title" OR typeof(old."title") <> typeof(new."title")) THEN 1 ELSE 0 END),
                json_patch('{}', json_object('title', CASE WHEN (old."title" IS NOT new."title" OR typeof(old."title") <> typeof(new."title")) THEN json_array(CASE WHEN typeof(old."title") = 'blob' THEN json_object('$b', 0) ELSE old."title" END, CASE WHEN typeof(new."title") = 'blob' THEN json_object('$b', 1) ELSE new."title" END) END)));
            INSERT INTO _h_blobs SELECT last_insert_rowid(), c, s, v FROM (SELECT 'title' AS c, 0 AS s, CASE WHEN (old."title" IS NOT new."title" OR typeof(old."title") <> typeof(new."title")) THEN old."title" END AS v UNION ALL SELECT 'title', 1, CASE WHEN (old."title" IS NOT new."title" OR typeof(old."title") <> typeof(new."title")) THEN new."title" END) WHERE typeof(v) = 'blob';
        END;
CREATE TRIGGER "_h_docs_d" AFTER DELETE ON "docs" WHEN (SELECT recording FROM _h_state) BEGIN
            INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES ((SELECT version FROM _h_state), 'docs', 'd', json_array(CASE WHEN typeof(old."title") = 'blob' THEN json_object('$b', hex(old."title")) ELSE old."title" END), 1,
                json_object('title', json_array(CASE WHEN typeof(old."title") = 'blob' THEN json_object('$b', 0) ELSE old."title" END, NULL)));
            INSERT INTO _h_blobs SELECT last_insert_rowid(), c, s, v FROM (SELECT 'title' AS c, 0 AS s, old."title" AS v) WHERE typeof(v) = 'blob';
        END;
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('_h_versions',1);
COMMIT;
