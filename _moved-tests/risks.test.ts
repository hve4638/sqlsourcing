// 설계 문서의 위험 항목. 시제품에서 실제로 틀린 결과가 나왔던 경우들이다.

import { afterEach, describe, expect, test } from 'vitest';
import { HistoryError, openHistory, type History, type Migration } from './index';
import { isBun, mismatches, record, tempDir, testDrivers, tree } from './test-helpers';

describe.each(await testDrivers())('$name', ({ open, openBigInt }) => {
    let db: History;
    const start = (...migrations: Migration[]) => (db = openHistory(open(), { migrations }));
    const w = (...sqls: string[]) => db.transaction(() => { for (const s of sqls) db.run(s); });
    const rows = (sql: string) => JSON.stringify(db.all(sql));
    afterEach(() => db?.close());

    test('사용자 트리거: 이동 중에는 실행하지 않고, 등록한 트리거만 실행한다', () => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, owner TEXT);
                CREATE TABLE stats (id INTEGER PRIMARY KEY, edits INTEGER);
                CREATE TABLE audit (n INTEGER PRIMARY KEY, what TEXT);
                CREATE VIRTUAL TABLE docs_fts USING fts5 (title);
                INSERT INTO stats VALUES (1, 0);
                CREATE TRIGGER user_count AFTER UPDATE ON docs BEGIN
                    UPDATE stats SET edits = edits + 1 WHERE id = 1;
                    INSERT INTO audit (what) VALUES ('docs ' || new.id || ' 수정');
                END;
                CREATE TRIGGER fts_i AFTER INSERT ON docs BEGIN INSERT INTO docs_fts (rowid, title) VALUES (new.id, new.title); END;
                CREATE TRIGGER fts_d AFTER DELETE ON docs BEGIN DELETE FROM docs_fts WHERE rowid = old.id; END;
                CREATE TRIGGER fts_u AFTER UPDATE ON docs BEGIN UPDATE docs_fts SET rowid = new.id, title = new.title WHERE rowid = old.id; END;
            `);
            m.track('docs', { title: 'weak' });
            m.track('stats', { edits: 'weak' });
            for (const name of ['fts_i', 'fts_d', 'fts_u']) m.replayTrigger(name);
        });
        const base = db.head;
        w(`INSERT INTO docs VALUES (1, '사과 파이', 'x'), (2, '배 주스', 'x')`);
        w(`UPDATE docs SET title = '사과 주스' WHERE id = 1`);
        w(`UPDATE docs SET owner = 'y' WHERE id = 2`);
        w(`UPDATE docs SET title = '포도 주스' WHERE id = 2`);
        w(`DELETE FROM docs WHERE id = 1`);
        w(`UPDATE docs SET title = '포도 젤리' WHERE id = 2`);
        const audit = () => db.get<{ n: number }>('SELECT count(*) AS n FROM audit')!.n;
        const auditRows = audit();
        const triggers = () => rows(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`);
        const triggersBefore = triggers();
        const dump = () => rows('SELECT * FROM docs ORDER BY id') + rows('SELECT * FROM stats');
        const ftsInSync = () => rows('SELECT rowid AS id, title FROM docs_fts ORDER BY rowid') === rows('SELECT id, title FROM docs ORDER BY id');

        const want = record(db, dump);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(audit()).toBe(auditRows);
        for (const v of db.versions()) {
            db.goto(v.id);
            expect(ftsInSync()).toBe(true);
        }
        db.goto(base + 2);
        expect(db.all(`SELECT rowid AS id FROM docs_fts WHERE docs_fts MATCH '사과'`)).toEqual([{ id: 1 }]);
        db.goto(base + 6);
        expect(triggers()).toBe(triggersBefore);

        w(`UPDATE docs SET title = '포도 잼' WHERE id = 2`);
        expect(db.get<{ edits: number }>('SELECT edits FROM stats')!.edits).toBe(5);
        expect(audit()).toBe(auditRows + 1);

        want.set(db.head, dump());
        expect(db.compress('weak')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
        for (const v of db.versions()) {
            db.goto(v.id);
            expect(ftsInSync()).toBe(true);
        }
    });

    test('UNIQUE 값을 맞바꾼 버전을 합친 뒤에도 이동한다', () => {
        start((m) => {
            m.exec(`CREATE TABLE seats (id INTEGER PRIMARY KEY, name TEXT, slot INTEGER UNIQUE, owner TEXT)`);
            m.track('seats', { id: 'weak', slot: 'weak', name: 'weak' });
        });
        w(`INSERT INTO seats VALUES (1, 'A', 1, 'x'), (2, 'B', 2, 'x'), (3, 'C', 3, 'x')`);
        w(`UPDATE seats SET owner = 'y' WHERE id = 1`);
        w(`UPDATE seats SET slot = 99 WHERE id = 1`, `UPDATE seats SET slot = 1 WHERE id = 2`, `UPDATE seats SET slot = 2 WHERE id = 1`);
        w(`UPDATE seats SET name = 'A2' WHERE id = 1`);
        w(`DELETE FROM seats WHERE id = 3`);
        w(`UPDATE seats SET slot = 3 WHERE id = 2`);
        w(`INSERT INTO seats VALUES (4, 'D', 1, 'x')`);
        const dump = () => rows('SELECT * FROM seats ORDER BY id');
        const want = record(db, dump);
        expect(db.compress('weak')).toBe(3);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('기본 키를 바꾼 버전을 합친 뒤에도 값이 정확하다', () => {
        start((m) => {
            m.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, owner TEXT)`);
            m.track('t', { id: 'weak', v: 'weak' });
        });
        w(`INSERT INTO t VALUES (1, 'a', 'x'), (5, 'e', 'x')`);
        w(`UPDATE t SET owner = 'y' WHERE id = 1`);
        w(`UPDATE t SET id = 2 WHERE id = 1`);
        w(`UPDATE t SET v = 'b' WHERE id = 2`);
        w(`INSERT INTO t VALUES (1, 'new', 'x')`);
        w(`UPDATE t SET id = 9 WHERE id = 5`, `UPDATE t SET id = 5 WHERE id = 2`, `UPDATE t SET id = 2 WHERE id = 9`);
        w(`DELETE FROM t WHERE id = 1`);
        w(`UPDATE t SET v = 'c' WHERE id = 5`);
        const dump = () => rows('SELECT * FROM t ORDER BY id');
        const want = record(db, dump);
        expect(db.compress('weak')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
        // 이미 합친 버전을 한 번 더 합친다.
        expect(db.compress('strong')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('BLOB: 늘리지 않고 저장하고, 이동과 압축 뒤에도 같다', () => {
        start((m) => {
            m.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, name TEXT, data BLOB, owner TEXT)`);
            m.track('files', { name: 'weak', data: 'weak' });
        });
        w(`INSERT INTO files VALUES (1, 'a', x'00ff10', 'x'), (2, 'b', NULL, 'x'), (3, 'c', '{"$b":0}', 'x')`);
        w(`UPDATE files SET owner = 'y' WHERE id = 1`);
        w(`UPDATE files SET data = x'aabb' WHERE id = 1`);
        w(`UPDATE files SET data = x'01' WHERE id = 2`);
        w(`UPDATE files SET data = '글' WHERE id = 1`);
        w(`UPDATE files SET data = x'00ff10' WHERE id = 1`, `UPDATE files SET name = 'a2' WHERE id = 1`);
        w(`DELETE FROM files WHERE id = 2`);
        w(`UPDATE files SET owner = 'z' WHERE id = 3`);
        w(`UPDATE files SET data = zeroblob(100000) WHERE id = 3`);
        w(`UPDATE files SET data = randomblob(100000) WHERE id = 3`);
        w(`UPDATE files SET data = x'' WHERE id = 3`);
        const dump = () => rows('SELECT id, name, typeof(data) AS t, hex(data) AS h, owner FROM files ORDER BY id');
        const want = record(db, dump);
        const stored = () => db.get<{ n: number }>('SELECT coalesce(sum(length(value)), 0) AS n FROM _h_blobs')!.n;
        expect(mismatches(db, dump, want)).toEqual([]);
        // 기록에 나온 BLOB 값의 길이를 모두 더한 값이다. 같은 값이 한 기록의 새 값과 다음 기록의 이전 값으로 두 번 나온다.
        expect(stored()).toBe(400015);
        // 표시와 같은 모양의 글은 글로 남는다.
        db.goto(db.versions()[1]!.id);
        expect(db.get(`SELECT typeof(data) AS t, data FROM files WHERE id = 3`)).toEqual({ t: 'text', data: '{"$b":0}' });

        expect(db.compress('weak')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(stored()).toBe(5);
        expect(db.get<{ n: number }>('SELECT count(*) AS n FROM _h_blobs WHERE log NOT IN (SELECT id FROM _h_log)')!.n).toBe(0);
    });

    test('BLOB 기본 키', () => {
        start((m) => {
            m.exec(`CREATE TABLE k (id BLOB PRIMARY KEY, v TEXT, owner TEXT)`);
            m.track('k', { id: 'weak', v: 'weak' });
        });
        // x'01' 은 JSONB 로도 읽히는 값이다.
        w(`INSERT INTO k VALUES (x'01', 'a', 'x'), (x'00112233445566778899aabbccddeeff', 'u', 'x'), ('01', '글 키', 'x')`);
        w(`UPDATE k SET owner = 'y' WHERE id = x'01'`);
        w(`UPDATE k SET v = 'b' WHERE id = x'01'`);
        w(`UPDATE k SET id = x'02' WHERE id = x'01'`);
        w(`UPDATE k SET v = 'c' WHERE id = x'02'`);
        w(`DELETE FROM k WHERE id = x'00112233445566778899aabbccddeeff'`);
        w(`UPDATE k SET v = 'd' WHERE id = x'02'`);
        const dump = () => rows('SELECT typeof(id) AS t, hex(id) AS id, v, owner FROM k ORDER BY 1, 2');
        const want = record(db, dump);
        expect(db.get<{ pk: string }>('SELECT pk FROM _h_log ORDER BY id LIMIT 1')!.pk).toBe('[{"$b":"01"}]');
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(db.compress('weak')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('정수 0 을 실수 0.0 으로 바꾼 수정도 기록한다', () => {
        start((m) => {
            m.exec(`CREATE TABLE n (id INTEGER PRIMARY KEY, v)`);
            m.track('n');
        });
        w(`INSERT INTO n VALUES (1, 0)`);
        w(`UPDATE n SET v = 0.0 WHERE id = 1`);
        const type = () => db.get<{ t: string }>('SELECT typeof(v) AS t FROM n')!.t;
        expect(type()).toBe('real');
        db.undo();
        expect(type()).toBe('integer');
        db.redo();
        expect(type()).toBe('real');
    });

    test('실수는 자리수를 잃지 않고 되돌아온다', () => {
        start((m) => {
            m.exec(`CREATE TABLE r (id INTEGER PRIMARY KEY, v)`);
            m.track('r');
        });
        // 0.1 + 0.2 는 15자리로 적으면 0.3 이 된다. 1e300 / 3 은 글로 적었다가 되읽으면 다른 실수가 되는 SQLite 판이 있다.
        const dump = () => JSON.stringify(db.all('SELECT typeof(v) AS t, v FROM r'));
        w(`INSERT INTO r VALUES (1, 0.1 + 0.2)`);
        const first = db.head;
        w(`UPDATE r SET v = 1e300 / 3`);
        w(`UPDATE r SET v = 2.5e-320`);
        w(`UPDATE r SET v = 3`);
        w(`UPDATE r SET v = 3.0`);
        w(`DELETE FROM r`);
        const want = record(db, dump);
        expect(want.get(first)).toBe(JSON.stringify([{ t: 'real', v: 0.1 + 0.2 }]));
        expect(want.get(first + 1)).toBe(JSON.stringify([{ t: 'real', v: 1e300 / 3 }]));
        expect(mismatches(db, dump, want)).toEqual([]);
        db.compress('strong');
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('기본 키 값이 실수이거나 NULL 인 행은 쓰지 못한다', () => {
        start((m) => {
            m.exec(`CREATE TABLE r (k PRIMARY KEY, v)`);
            m.track('r');
        });
        expect(() => w(`INSERT INTO r VALUES (0.5, 'a')`)).toThrow(/실수/);
        // SQLite 는 INTEGER PRIMARY KEY 가 아닌 기본 키 열에 NULL 을 허용한다.
        expect(() => w(`INSERT INTO r (v) VALUES ('a')`)).toThrow(/NULL/);
        expect(rows('SELECT count(*) AS n FROM r')).toBe('[{"n":0}]');
        w(`INSERT INTO r VALUES (1, 'a')`);
        const head = db.head;
        expect(() => w(`UPDATE r SET k = 1.5`)).toThrow(/실수/);
        expect(rows('SELECT k, v FROM r')).toBe('[{"k":1,"v":"a"}]');
        expect(db.head).toBe(head);
    });

    test('열이 수백 개인 테이블도 기록한다', () => {
        // 열 251개부터 트리거의 UNION ALL 이 SQLite 의 기본 한도(500항)를 넘었다. 520개는 열 하나당 한 항인 문장도 한도를 넘는다.
        const n = 520, last = `m${n - 2}`;
        start((m) => {
            m.exec(`CREATE TABLE w (id INTEGER PRIMARY KEY, ${Array.from({ length: n - 1 }, (_, i) => `m${i}`).join(', ')}, UNIQUE (m0))`);
            m.track('w', { m1: 'weak', [last]: 'keep' });
        });
        const dump = () => rows(`SELECT id, m0, m1, typeof(${last}) AS t, hex(${last}) AS h FROM w ORDER BY id`);
        w(`INSERT INTO w (id, m0, m1, ${last}) VALUES (1, 'a', 0.1 + 0.2, x'00ff')`);
        w(`INSERT INTO w (id, m0, m1, ${last}) VALUES (2, 'b', 2, 'z')`);
        w(`UPDATE w SET m0 = 't' WHERE id = 1`, `UPDATE w SET m0 = 'a' WHERE id = 2`, `UPDATE w SET m0 = 'b' WHERE id = 1`);
        w(`UPDATE w SET m1 = 3 WHERE id = 2`);
        expect(rows('SELECT grade, changes FROM _h_log ORDER BY id DESC LIMIT 1')).toBe(JSON.stringify([{ grade: 0, changes: '{"m1":[2,3]}' }]));
        w(`UPDATE w SET ${last} = 5 WHERE id = 1`);
        expect(rows('SELECT grade FROM _h_log ORDER BY id DESC LIMIT 1')).toBe('[{"grade":2}]');
        w(`DELETE FROM w WHERE id = 2`);
        // 열이 많으면 이동 한 번이 느리다. 모든 쌍을 비교하지 않고 버전마다 한 번씩만 간다.
        const want = record(db, dump);
        db.compress('strong');
        for (const v of db.versions()) {
            db.goto(v.id);
            expect(dump()).toBe(want.get(v.id));
        }
    }, 30_000);

    test('TEMP 트리거도 이동 중에는 실행하지 않고, TEMP 트리거로 남는다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY);
                CREATE TABLE audit (id INTEGER PRIMARY KEY);
                CREATE TEMPORARY TRIGGER "log insert" AFTER INSERT ON main.docs BEGIN INSERT INTO audit VALUES (new.id); END;
            `);
            m.track('docs');
            m.track('audit');
        }] });
        const dump = () => rows('SELECT id FROM docs') + rows('SELECT id FROM audit');
        for (let i = 0; i < 2; i++) {
            w(`INSERT INTO docs VALUES (7)`);
            db.undo();
            expect(dump()).toBe('[][]');
            db.redo();
            expect(dump()).toBe('[{"id":7}][{"id":7}]');
            db.undo();
        }
        expect(JSON.stringify(d.all(`SELECT name FROM temp.sqlite_master WHERE type = 'trigger'`))).toBe('[{"name":"log insert"}]');
        expect(JSON.stringify(d.all(`SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND substr(name, 1, 3) <> '_h_'`))).toBe('[]');
    });

    test('등록한 트리거와 이름이 같은 TEMP 트리거는 이동 중에 실행하지 않는다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE search (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE audit (n INTEGER PRIMARY KEY, what TEXT);
                INSERT INTO docs VALUES (1, 'original');
                INSERT INTO search VALUES (1, 'original');
                CREATE TRIGGER refresh AFTER UPDATE ON docs BEGIN UPDATE search SET title = new.title WHERE id = new.id; END;
            `);
            m.track('docs');
            m.track('audit');
            m.replayTrigger('refresh');
        }] });
        // 파일의 refresh 와 이름만 같은, 이 연결의 TEMP 트리거.
        d.exec(`CREATE TEMP TRIGGER refresh AFTER UPDATE ON main.docs BEGIN INSERT INTO audit (what) VALUES (new.title); END`);
        const dump = () => rows('SELECT docs.title, search.title AS indexed FROM docs JOIN search USING (id)') + rows('SELECT what FROM audit');
        w(`UPDATE docs SET title = 'published' WHERE id = 1`);
        expect(dump()).toBe('[{"title":"published","indexed":"published"}][{"what":"published"}]');
        expect(db.undo()).toBe(true);
        expect(dump()).toBe('[{"title":"original","indexed":"original"}][]');
        expect(db.redo()).toBe(true);
        expect(dump()).toBe('[{"title":"published","indexed":"published"}][{"what":"published"}]');
        expect(JSON.stringify(d.all(`SELECT name FROM temp.sqlite_master WHERE type = 'trigger'`))).toBe('[{"name":"refresh"}]');
        expect(JSON.stringify(d.all(`SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND substr(name, 1, 3) <> '_h_'`))).toBe('[{"name":"refresh"}]');
    });

    test.each([false, true])('UTF-8 이 아닌 바이트가 든 글도 그대로 되돌린다 (압축=%s)', (compressed) => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT, note TEXT);
                CREATE TABLE tags (name TEXT PRIMARY KEY, n INTEGER);
                INSERT INTO docs VALUES (1, CAST(x'80' AS TEXT), 'a'), (2, 'plain', CAST(x'61C3' AS TEXT));
            `);
            m.track('docs', { body: 'weak', note: 'weak' });
            m.track('tags', { n: 'weak' });
        });
        // JS 로 읽으면 값이 달라지므로 SQL 안에서 바이트로 비교한다.
        const dump = () => rows('SELECT id, typeof(body) AS t, hex(body) AS body, hex(note) AS note FROM docs ORDER BY id') + rows('SELECT typeof(name) AS t, hex(name) AS name, n FROM tags ORDER BY 1, 2');
        const base = db.head;
        w(`UPDATE docs SET body = 'draft' WHERE id = 1`);
        w(`UPDATE docs SET body = CAST(x'FF41' AS TEXT), note = CAST(x'ED' AS TEXT) WHERE id = 1`);
        w(`UPDATE docs SET body = 'final' WHERE id = 1`);
        // U+FFFD 는 올바른 UTF-8 이다. 빈 글도 올바른 값이다.
        w(`UPDATE docs SET note = char(65533) || 'x' WHERE id = 2`);
        w(`UPDATE docs SET note = '' WHERE id = 2`);
        w(`UPDATE docs SET note = 'end' WHERE id = 2`);
        // 기본 키에 그런 바이트가 있는 행.
        w(`INSERT INTO tags VALUES (CAST(x'80' AS TEXT), 1)`);
        w(`UPDATE tags SET n = 2`);
        w(`UPDATE tags SET n = 3`);
        // 키를 보통의 글에서 그런 글로 바꾼다. 바이트가 같은 BLOB 키의 행이 따로 있다.
        w(`INSERT INTO tags VALUES ('a', 10), (x'81', 20)`);
        w(`UPDATE tags SET name = CAST(x'81' AS TEXT) WHERE name = 'a'`);
        w(`UPDATE tags SET n = 21 WHERE typeof(name) = 'blob'`);
        w(`UPDATE tags SET n = 22 WHERE typeof(name) = 'blob'`);
        const want = record(db, dump, base);
        expect(want.get(base)).toBe('[{"id":1,"t":"text","body":"80","note":"61"},{"id":2,"t":"text","body":"706C61696E","note":"61C3"}][]');
        if (compressed) {
            // docs 의 버전은 합쳐진다. 기본 키에 그런 바이트가 있는 tags 의 버전은 합치지 않는다.
            const before = db.versions().length;
            expect(db.compress('strong')).toBeGreaterThan(0);
            expect(db.versions().length).toBeGreaterThan(before - 12);
            expect(db.compress('strong')).toBe(0);
        }
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('같은 이름의 TEMP 테이블에 건 TEMP 트리거는 이동 중에도 떼지 않는다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE main.docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE main.search (id INTEGER PRIMARY KEY, title TEXT);
                INSERT INTO main.docs VALUES (1, 'draft');
                INSERT INTO main.search VALUES (1, 'draft');
                CREATE TRIGGER main.reindex AFTER UPDATE ON docs BEGIN UPDATE search SET title = new.title WHERE id = new.id; END;
            `);
            m.track('docs');
            m.replayTrigger('reindex');
        }] });
        // 이 연결에만 있는 사본과 미리 보기. temp.docs 는 기록하는 main.docs 와 이름만 같다.
        d.exec(`
            CREATE TEMP TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
            CREATE TEMP TABLE preview (id INTEGER PRIMARY KEY, title TEXT);
            CREATE TEMP TABLE audit (n INTEGER PRIMARY KEY, what TEXT);
            INSERT INTO temp.docs VALUES (1, 'draft');
            INSERT INTO temp.preview VALUES (1, 'draft');
            CREATE TEMP TRIGGER mirror AFTER UPDATE ON main.search BEGIN UPDATE docs SET title = new.title WHERE id = new.id; END;
            CREATE TEMP TRIGGER render AFTER UPDATE ON temp.docs BEGIN UPDATE preview SET title = new.title WHERE id = new.id; END;
            CREATE TEMP TRIGGER watch AFTER UPDATE ON main.docs BEGIN INSERT INTO audit (what) VALUES (new.title); END;
        `);
        const dump = () => rows('SELECT title FROM main.docs') + rows('SELECT title FROM main.search') + rows('SELECT title FROM temp.docs') + rows('SELECT title FROM temp.preview') + rows('SELECT what FROM temp.audit');
        db.run(`UPDATE main.docs SET title = 'published' WHERE id = 1`);
        const all = (title: string) => `[{"title":"${title}"}]`.repeat(4);
        expect(dump()).toBe(all('published') + '[{"what":"published"}]');
        // 사본과 미리 보기는 함께 돌아온다. main.docs 에 건 TEMP 트리거(watch)는 이동 중에 실행하지 않는다.
        expect(db.undo()).toBe(true);
        expect(dump()).toBe(all('draft') + '[{"what":"published"}]');
        expect(db.redo()).toBe(true);
        expect(dump()).toBe(all('published') + '[{"what":"published"}]');
        expect(JSON.stringify(d.all(`SELECT name FROM temp.sqlite_master WHERE type = 'trigger' ORDER BY name`))).toBe('[{"name":"mirror"},{"name":"render"},{"name":"watch"}]');
    });

    test('TEMP 트리거의 정의가 복잡해도 main 에 건 것을 가려낸다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`CREATE TABLE main.events (id INTEGER PRIMARY KEY, "begin" TEXT, "on" TEXT); INSERT INTO main.events VALUES (1, '09:00', 'a')`);
            m.track('events');
        }] });
        // 같은 이름의 TEMP 테이블이 있다. 아래 트리거들은 모두 main.events 에 걸려 있어서 이동 중에 실행되면 안 된다.
        d.exec(`
            CREATE TEMP TABLE events (id INTEGER PRIMARY KEY);
            CREATE TEMP TABLE notifications (n INTEGER PRIMARY KEY, what TEXT);
            CREATE TEMP TRIGGER notify_start AFTER UPDATE OF "begin" ON main.events BEGIN INSERT INTO notifications (what) VALUES ('1 ' || new."begin"); END;
            CREATE TEMP TRIGGER "notify ""on""" AFTER UPDATE OF /* ON temp.events */ "on", [begin] -- ON temp.events
                ON "main" . [events] WHEN new."begin" <> 'ON temp.x' BEGIN INSERT INTO notifications (what) VALUES ('2 ' || new."begin"); END;
            CREATE TEMP TRIGGER notify_backtick AFTER UPDATE ON \`MAIN\`.events BEGIN INSERT INTO notifications (what) VALUES ('3 ' || new."begin"); END;
        `);
        const sent = () => rows('SELECT what FROM temp.notifications ORDER BY n');
        db.run(`UPDATE main.events SET "begin" = '10:00' WHERE id = 1`);
        const after = sent();
        expect(JSON.parse(after)).toHaveLength(3);
        expect(db.undo()).toBe(true);
        expect(rows('SELECT "begin" FROM main.events')).toBe('[{"begin":"09:00"}]');
        expect(sent()).toBe(after);
        expect(db.redo()).toBe(true);
        expect(sent()).toBe(after);
        expect(d.all(`SELECT name FROM temp.sqlite_master WHERE type = 'trigger'`)).toHaveLength(3);
    });

    test.each(['여는 연결에 미리 설정', '연 뒤에 설정'])('결과 열 이름에 테이블 이름을 붙이는 설정에서도 동작한다 (%s)', (when) => {
        const d = open();
        // 오래된 설정이다. SELECT value FROM t 의 열 이름이 value 가 아닌 t.value 가 된다.
        const pragma = () => d.exec('PRAGMA short_column_names = OFF; PRAGMA full_column_names = ON');
        if (when === '여는 연결에 미리 설정') pragma();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT UNIQUE, body TEXT); INSERT INTO docs VALUES (1, 'a', ''), (2, 'b', '')`);
            m.track('docs', { title: 'weak', body: 'weak' });
            expect(m.get('SELECT title FROM docs WHERE id = 1')).toEqual(when === '여는 연결에 미리 설정' ? { 'docs.title': 'a' } : { title: 'a' });
        }] });
        pragma();
        // 앱이 읽는 결과는 설정을 따른다.
        expect(db.get('SELECT title FROM docs WHERE id = 1')).toEqual({ 'docs.title': 'a' });
        const dump = () => JSON.stringify(db.all('SELECT id AS id, title AS title, body AS body FROM docs ORDER BY id'));
        const base = db.head;
        expect(base).toBe(1);
        db.run(`UPDATE docs SET title = 'tmp' WHERE id = 1`, [], { label: '이름' });
        db.run(`UPDATE docs SET title = 'a' WHERE id = 2`);
        db.run(`UPDATE docs SET title = 'b', body = 'x' WHERE id = 1`);
        expect(db.versions().map((v) => [v.id, v.parent, v.label])).toEqual([[1, 0, null], [2, 1, '이름'], [3, 2, null], [4, 3, null]]);
        expect(db.savePoint('여기')).toMatchObject({ version: 4, name: '여기' });
        expect(db.savePoints().map((s) => [s.version, s.name])).toEqual([[4, '여기']]);
        const want = record(db, dump, base);
        expect(mismatches(db, dump, want)).toEqual([]);
        db.goto(base);
        db.removeSavePoint(db.savePoints()[0]!.id);
        expect(db.compress('strong')).toBe(2);
        expect(mismatches(db, dump, want)).toEqual([]);
        db = openHistory(d, { migrations: [(m) => { m.track('docs'); }, (m) => { m.exec('ALTER TABLE docs ADD COLUMN note TEXT'); }] });
        expect(db.versions().at(-1)!.kind).toBe('migration');
    });

    test('붙인 DB 의 같은 이름 테이블에 건 TEMP 트리거는 이동 중에도 떼지 않는다', () => {
        const tmp = tempDir();
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE main.docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE main.search (id INTEGER PRIMARY KEY, title TEXT);
                INSERT INTO main.docs VALUES (1, 'draft');
                INSERT INTO main.search VALUES (1, 'draft');
                CREATE TRIGGER main.reindex AFTER UPDATE ON docs BEGIN UPDATE search SET title = new.title WHERE id = new.id; END;
            `);
            m.track('docs');
            m.replayTrigger('reindex');
        }] });
        try {
            // 붙인 DB 에 기록하는 테이블과 이름이 같은 테이블이 있다. render 는 그 테이블에 걸려 있다.
            d.exec(`ATTACH '${tmp.file('aux.db')}' AS aux`);
            d.exec(`
                CREATE TABLE aux.docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE aux.jobs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TEMP TABLE preview (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TEMP TABLE audit (n INTEGER PRIMARY KEY, what TEXT);
                INSERT INTO aux.docs VALUES (1, 'draft');
                INSERT INTO aux.jobs VALUES (1, 'draft');
                INSERT INTO temp.preview VALUES (1, 'draft');
                -- 트리거 안에서는 스키마 이름을 쓸 수 없다. aux 의 트리거 안에서 docs 는 aux.docs 다.
                CREATE TEMP TRIGGER mirror AFTER UPDATE ON main.search BEGIN UPDATE jobs SET title = new.title WHERE id = new.id; END;
                CREATE TRIGGER aux.deliver AFTER UPDATE ON jobs BEGIN UPDATE docs SET title = new.title WHERE id = new.id; END;
                CREATE TEMP TRIGGER render AFTER UPDATE ON "AUX" . docs BEGIN UPDATE preview SET title = new.title WHERE id = new.id; END;
                CREATE TEMP TRIGGER watch AFTER UPDATE ON docs BEGIN INSERT INTO audit (what) VALUES (new.title); END;
            `);
            const dump = () => rows('SELECT title FROM main.docs') + rows('SELECT title FROM main.search') + rows('SELECT title FROM aux.docs') + rows('SELECT title FROM temp.preview') + rows('SELECT what FROM temp.audit');
            const all = (title: string) => `[{"title":"${title}"}]`.repeat(4);
            db.run(`UPDATE main.docs SET title = 'published' WHERE id = 1`);
            expect(dump()).toBe(all('published') + '[{"what":"published"}]');
            // 스키마를 적지 않은 watch 는 main.docs 에 걸려 있으므로 이동 중에 실행하지 않는다.
            expect(db.undo()).toBe(true);
            expect(dump()).toBe(all('draft') + '[{"what":"published"}]');
            expect(db.redo()).toBe(true);
            expect(dump()).toBe(all('published') + '[{"what":"published"}]');
        }
        finally {
            d.exec('DETACH aux');
            tmp.remove();
        }
    });

    test('U+FEFF 로 시작하는 이름과 값도 그대로 다룬다', () => {
        // CSV 의 첫 머리글에 바이트 순서 표시가 남으면 이런 이름이 된다. bun:sqlite 는 묶는 글의 첫 U+FEFF 를 뗀다.
        const bom = '\uFEFF';
        start((m) => {
            m.exec(`
                CREATE TABLE "${bom}sheet" (id INTEGER PRIMARY KEY, "${bom}amount" REAL, note TEXT);
                CREATE TABLE cache (id INTEGER PRIMARY KEY, note TEXT);
                CREATE TRIGGER "${bom}sync" AFTER UPDATE ON "${bom}sheet" BEGIN INSERT OR REPLACE INTO cache VALUES (new.id, new.note); END;
                INSERT INTO "${bom}sheet" VALUES (1, 1.5, 'a'), (2, NULL, 'b');
            `);
            m.track(`${bom}sheet`, { [`${bom}amount`]: 'weak', note: 'weak' });
            m.replayTrigger(`${bom}sync`);
        });
        const dump = () => rows(`SELECT id, "${bom}amount" AS amount, hex(note) AS note FROM "${bom}sheet" ORDER BY id`) + rows('SELECT id, hex(note) AS note FROM cache ORDER BY id');
        const base = db.head;
        for (const amount of [2.5, 3.5]) db.run(`UPDATE "${bom}sheet" SET "${bom}amount" = ?`, [amount]);
        // 값으로 넘긴 글도 첫 문자가 남아야 한다.
        db.run(`UPDATE "${bom}sheet" SET note = ? WHERE id = 1`, [`${bom}first`]);
        db.run(`UPDATE "${bom}sheet" SET note = ? WHERE id = 1`, [`${bom}${bom}twice`]);
        expect(db.get(`SELECT hex(note) AS note FROM "${bom}sheet" WHERE note = ?`, [`${bom}${bom}twice`])).toEqual({ note: 'EFBBBFEFBBBF7477696365' });
        const want = record(db, dump, base);
        // 등록한 트리거가 이동 중에도 cache 를 맞춘다. 처음으로 돌아가면 cache 에 그때의 값이 들어 있다.
        expect(want.get(base)).toBe('[{"id":1,"amount":1.5,"note":"61"},{"id":2,"amount":null,"note":"62"}][{"id":1,"note":"61"},{"id":2,"note":"62"}]');
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(db.compress('strong')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('JSON 함수가 만든 글도 글로 기록한다', () => {
        start((m) => {
            m.exec(`CREATE TABLE j (k TEXT PRIMARY KEY, body TEXT, extra)`);
            m.track('j', { extra: 'weak' });
        });
        const dump = () => rows('SELECT k, body, typeof(body) AS t, extra, typeof(extra) AS e FROM j ORDER BY k');
        w(`INSERT INTO j VALUES (json_quote('a'), json_object('x', 1), json_array(1, 'two'))`);
        expect(dump()).toBe(JSON.stringify([{ k: '"a"', body: '{"x":1}', t: 'text', extra: '[1,"two"]', e: 'text' }]));
        w(`UPDATE j SET body = json_quote('plain'), extra = '{"a":[1,2]}' -> '$.a'`);
        w(`UPDATE j SET extra = json('[ 3 ]')`);
        w(`UPDATE j SET k = json_object('id', 7)`);
        w(`DELETE FROM j`);
        const want = record(db, dump);
        expect(mismatches(db, dump, want)).toEqual([]);
        db.compress('strong');
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('테이블과 트리거 이름의 대소문자가 달라도 같은 것으로 본다', () => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE audit (id INTEGER PRIMARY KEY);
                CREATE TABLE cache (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TRIGGER audit_insert AFTER INSERT ON DOCS BEGIN INSERT INTO audit VALUES (new.id); END;
                CREATE TRIGGER Cache_Sync AFTER INSERT ON Docs BEGIN INSERT INTO cache VALUES (new.id, new.title); END;
                CREATE TRIGGER cache_drop AFTER DELETE ON docs BEGIN DELETE FROM cache WHERE id = old.id; END;
            `);
            m.track('DOCS');
            m.track('docs', { title: 'weak' });
            m.track('Audit');
            m.replayTrigger('CACHE_SYNC');
            m.replayTrigger('cache_drop');
        });
        expect(rows('SELECT tbl FROM _h_tables ORDER BY tbl')).toBe('[{"tbl":"audit"},{"tbl":"docs"}]');
        const dump = () => rows('SELECT * FROM docs') + rows('SELECT * FROM audit') + rows('SELECT * FROM cache');
        for (let i = 0; i < 2; i++) {
            w(`INSERT INTO docs VALUES (1, '가')`);
            expect(dump()).toBe('[{"id":1,"title":"가"}][{"id":1}][{"id":1,"title":"가"}]');
            db.undo();
            expect(dump()).toBe('[][][]');
            db.redo();
            expect(dump()).toBe('[{"id":1,"title":"가"}][{"id":1}][{"id":1,"title":"가"}]');
            db.undo();
        }
    });

    test('드라이버가 정수를 bigint 로 줘도 동작한다', () => {
        db = openHistory(openBigInt(), { migrations: [(m) => {
            m.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE, v)`);
            m.track('t', { v: 'weak' });
        }] });
        // 행에 bigint 가 있으면 JSON.stringify 를 쓸 수 없어서 SQL 안에서 글로 만든다.
        const dump = () => db.get<{ j: string }>(`SELECT json_group_array(json_array(id, code, typeof(v), quote(v))) AS j FROM (SELECT * FROM t ORDER BY id)`)!.j;
        w(`INSERT INTO t VALUES (9007199254740993, 'A', 1), (2, 'B', 0.1 + 0.2)`);
        expect(db.get('SELECT id FROM t ORDER BY id DESC')).toEqual({ id: 9007199254740993n });
        w(`UPDATE t SET v = 2 WHERE id = 2`);
        w(`UPDATE t SET code = 'T' WHERE id = 2`, `UPDATE t SET code = 'B' WHERE id = 9007199254740993`, `UPDATE t SET code = 'A' WHERE id = 2`);
        w(`UPDATE t SET v = x'01' WHERE id = 2`);
        const mid = db.head;
        w(`DELETE FROM t WHERE id = 2`);
        db.goto(mid);
        w(`UPDATE t SET v = 3 WHERE id = 2`);
        const saved = db.savePoint('가지');
        expect(db.versions().every((v) => typeof v.id === 'number' && typeof v.parent === 'number' && typeof v.at === 'number')).toBe(true);
        expect(db.savePoints()).toEqual([{ id: 1, version: db.head, name: '가지', at: saved.at }]);
        expect(db.undo()).toBe(true);
        expect(db.redo()).toBe(true);
        const want = record(db, dump);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(db.compress('strong')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('사용자 트리거가 같은 행을 고쳐도 이동한 뒤의 쓰기를 다시 되돌린다', () => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TRIGGER caps AFTER INSERT ON docs BEGIN UPDATE docs SET title = upper(new.title) WHERE id = new.id; END;
            `);
            m.track('docs');
        });
        // 이동은 사용자 트리거를 뗐다가 다시 만든다. 그 뒤에도 행의 추가가 트리거의 수정보다 먼저 기록되어야 한다.
        for (let i = 0; i < 3; i++) {
            w(`INSERT INTO docs VALUES (1, 'draft')`);
            expect(rows('SELECT title FROM docs')).toBe('[{"title":"DRAFT"}]');
            expect(rows('SELECT op FROM _h_log WHERE version = (SELECT max(id) FROM _h_versions) ORDER BY id')).toBe('[{"op":"i"},{"op":"u"}]');
            expect(db.undo()).toBe(true);
            expect(rows('SELECT * FROM docs')).toBe('[]');
        }
        db.redo();
        expect(rows('SELECT title FROM docs')).toBe('[{"title":"DRAFT"}]');
    });

    test('합친 버전에서도 등록한 수정 트리거가 수정으로 실행된다', () => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, pos INTEGER UNIQUE);
                CREATE TABLE cache (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TRIGGER docs_cache AFTER UPDATE OF title ON docs BEGIN UPDATE cache SET title = new.title WHERE id = new.id; END;
                INSERT INTO docs VALUES (1, 'a', 1), (2, 'x', 2), (3, 'y', 3);
                INSERT INTO cache SELECT id, title FROM docs;
            `);
            m.track('docs');
            m.replayTrigger('docs_cache');
        });
        const dump = () => rows('SELECT d.id, d.title, c.title AS cached, d.pos FROM docs d JOIN cache c ON c.id = d.id ORDER BY d.id');
        w(`UPDATE docs SET title = 'b' WHERE id = 1`);
        w(`UPDATE docs SET title = 'c' WHERE id = 1`);
        // pos 를 한 칸씩 민다. 합친 뒤에는 한쪽 순서로만 제자리에서 고칠 수 있다.
        w(`UPDATE docs SET pos = pos + 10`, `UPDATE docs SET pos = pos - 9`, `UPDATE docs SET title = title || '!'`);
        const want = record(db, dump);
        expect(want.get(db.head)).toBe('[{"id":1,"title":"c!","cached":"c!","pos":2},{"id":2,"title":"x!","cached":"x!","pos":3},{"id":3,"title":"y!","cached":"y!","pos":4}]');
        expect(db.compress('strong')).toBe(2);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test.each([false, true])('등록한 수정 트리거가 안에서 REPLACE 를 써도 이동한다 (압축=%s)', (compressed) => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, slug TEXT UNIQUE ON CONFLICT REPLACE);
                CREATE TABLE search (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TRIGGER index_insert AFTER INSERT ON docs BEGIN INSERT OR REPLACE INTO search VALUES (new.id, new.title); END;
                CREATE TRIGGER index_update AFTER UPDATE ON docs BEGIN INSERT OR REPLACE INTO search VALUES (new.id, new.title); END;
                CREATE TRIGGER index_delete AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END;
                INSERT INTO docs VALUES (1, 'original', 'a'), (2, 'second', 'b');
            `);
            m.track('docs', { title: 'weak', slug: 'weak' });
            for (const name of ['index_insert', 'index_update', 'index_delete']) m.replayTrigger(name);
        });
        const dump = () => rows('SELECT docs.id, docs.title, docs.slug, search.title AS indexed FROM docs LEFT JOIN search USING (id) ORDER BY docs.id');
        const base = db.head;
        w(`UPDATE docs SET title = 'draft' WHERE id = 1`);
        w(`UPDATE docs SET title = 'published' WHERE id = 1`);
        // UNIQUE ON CONFLICT REPLACE 열에 겹치는 값을 넣는다. SQLite 가 문서 2 를 지운다.
        w(`UPDATE docs SET slug = 'b' WHERE id = 1`);
        expect(dump()).toBe('[{"id":1,"title":"published","slug":"b","indexed":"published"}]');
        w(`INSERT INTO docs VALUES (3, 'third', 'c')`);
        const want = record(db, dump, base);
        expect(want.get(base)).toBe('[{"id":1,"title":"original","slug":"a","indexed":"original"},{"id":2,"title":"second","slug":"b","indexed":"second"}]');
        if (compressed) expect(db.compress('strong')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test.each([[false, 'FAIL'], [true, 'FAIL'], [false, 'ROLLBACK'], [true, 'ROLLBACK']] as const)('등록한 트리거가 거부하면 이동이 실패하고 아무것도 바뀌지 않는다 (압축=%s, %s)', (compressed, how) => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE search (id INTEGER PRIMARY KEY, title TEXT, paused INTEGER DEFAULT 0);
                INSERT INTO docs VALUES (1, 'original');
                INSERT INTO search (id, title) SELECT id, title FROM docs;
                CREATE TRIGGER index_insert AFTER INSERT ON docs BEGIN INSERT INTO search (id, title) VALUES (new.id, new.title); END;
                CREATE TRIGGER index_delete AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END;
                -- FAIL 은 문장을 멈추지만 그 문장이 이미 바꾼 행은 되돌리지 않는다. ROLLBACK 은 트랜잭션을 끝낸다.
                CREATE TRIGGER index_update AFTER UPDATE ON docs WHEN old.title IS NOT new.title BEGIN
                    SELECT RAISE(${how}, 'index paused') WHERE (SELECT paused FROM search WHERE id = new.id);
                    UPDATE search SET title = new.title WHERE id = new.id;
                END;
            `);
            m.track('docs', { title: 'weak' });
            for (const name of ['index_insert', 'index_delete', 'index_update']) m.replayTrigger(name);
        });
        const dump = () => rows('SELECT docs.title, search.title AS indexed FROM docs JOIN search USING (id)');
        const base = db.head;
        w(`UPDATE docs SET title = 'draft'`);
        w(`UPDATE docs SET title = 'published'`);
        if (compressed) expect(db.compress('strong')).toBe(1);
        const tip = db.head;
        db.get(`UPDATE search SET paused = 1 RETURNING id`);
        expect(() => db.goto(base)).toThrow('index paused');
        expect(db.head).toBe(tip);
        expect(dump()).toBe('[{"title":"published","indexed":"published"}]');
        db.get(`UPDATE search SET paused = 0 RETURNING id`);
        db.goto(base);
        expect(dump()).toBe('[{"title":"original","indexed":"original"}]');
    });

    test.each([false, true])('등록한 트리거가 고치는 테이블에서 난 충돌은 이동을 실패시킨다 (압축=%s)', (compressed) => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, slug TEXT);
                CREATE TABLE search (id INTEGER PRIMARY KEY, slug TEXT UNIQUE);
                INSERT INTO docs VALUES (1, 'original');
                INSERT INTO search VALUES (1, 'original');
                CREATE TRIGGER index_insert AFTER INSERT ON docs BEGIN INSERT OR REPLACE INTO search VALUES (new.id, new.slug); END;
                CREATE TRIGGER index_update AFTER UPDATE ON docs BEGIN UPDATE search SET slug = new.slug WHERE id = new.id; END;
                CREATE TRIGGER index_delete AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END;
            `);
            m.track('docs', { slug: 'weak' });
            for (const name of ['index_insert', 'index_update', 'index_delete']) m.replayTrigger(name);
        });
        const dump = () => rows('SELECT slug FROM docs') + rows('SELECT id, slug FROM search ORDER BY id');
        const base = db.head;
        w(`UPDATE docs SET slug = 'draft'`);
        w(`UPDATE docs SET slug = 'published'`);
        if (compressed) expect(db.compress('strong')).toBe(1);
        const tip = db.head;
        // 기록하지 않는 색인 테이블에 다른 행이 비어 있던 이름을 쓴다.
        db.get(`INSERT INTO search VALUES (2, 'original') RETURNING id`);
        expect(() => db.goto(base)).toThrow('UNIQUE constraint failed: search.slug');
        expect(db.head).toBe(tip);
        expect(dump()).toBe('[{"slug":"published"}][{"id":1,"slug":"published"},{"id":2,"slug":"original"}]');
    });

    test('열 이름에 쉼표가 있어도 UNIQUE 값을 맞바꾼 버전을 합친 뒤에 이동한다', () => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, "Family, given" TEXT UNIQUE, a TEXT, "b, c" TEXT, lowered TEXT GENERATED ALWAYS AS (lower(a)) VIRTUAL, UNIQUE (a, "b, c"), UNIQUE (lowered));
                INSERT INTO docs (id, "Family, given", a, "b, c") VALUES (1, 'Kim, A', 'x', 'p'), (2, 'Lee, B', 'y', 'q');
            `);
            m.track('docs', { 'Family, given': 'weak', a: 'weak', 'b, c': 'weak' });
        });
        const dump = () => rows('SELECT id, "Family, given" AS n, a, "b, c" AS bc FROM docs ORDER BY id');
        const base = db.head;
        w(`UPDATE docs SET "Family, given" = 'tmp', a = 'tmp', "b, c" = 'tmp' WHERE id = 1`);
        w(`UPDATE docs SET "Family, given" = 'Kim, A', a = 'x', "b, c" = 'p' WHERE id = 2`);
        w(`UPDATE docs SET "Family, given" = 'Lee, B', a = 'y', "b, c" = 'q' WHERE id = 1`);
        const want = record(db, dump, base);
        expect(db.compress('strong')).toBe(2);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test.each(['docs_lower', `it's "lower"`, 'two\nlines', `'`])('식으로 만든 UNIQUE 색인의 값을 맞바꾼 버전을 합친 뒤에도 이동한다 (색인 이름 %j)', (index) => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, slug TEXT);
                CREATE UNIQUE INDEX "${index.replaceAll('"', '""')}" ON docs (lower(slug));
                INSERT INTO docs VALUES (1, 'A'), (2, 'B');
            `);
            m.track('docs', { slug: 'weak' });
        });
        const dump = () => rows('SELECT id, slug FROM docs ORDER BY id');
        const base = db.head;
        w(`UPDATE docs SET slug = 'tmp' WHERE id = 1`);
        w(`UPDATE docs SET slug = 'a' WHERE id = 2`);
        w(`UPDATE docs SET slug = 'b' WHERE id = 1`);
        const want = record(db, dump, base);
        expect(db.compress('strong')).toBe(2);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test.each(['ABORT', 'FAIL', 'IGNORE', 'ROLLBACK', 'REPLACE'])('UNIQUE 제약의 충돌 처리가 %s 여도 맞바꾼 버전을 합친 뒤에 이동한다', (policy) => {
        start((m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, name TEXT UNIQUE ON CONFLICT ${policy}, body TEXT);
                INSERT INTO docs VALUES (1, 'a', ''), (2, 'b', '');
            `);
            m.track('docs', { name: 'weak', body: 'weak' });
        });
        const dump = () => rows('SELECT id, name, body FROM docs ORDER BY id');
        const base = db.head;
        w(`UPDATE docs SET name = 'spare' WHERE id = 1`);
        w(`UPDATE docs SET name = 'a' WHERE id = 2`);
        w(`UPDATE docs SET name = 'b', body = 'x' WHERE id = 1`);
        const want = record(db, dump, base);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(db.compress('strong')).toBe(2);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(dump()).toBe('[{"id":1,"name":"b","body":"x"},{"id":2,"name":"a","body":""}]');
    });

    test('ON CONFLICT REPLACE 로 선언한 UNIQUE 열을 맞바꾼 버전을 합쳐도 행이 사라지지 않는다', () => {
        start((m) => {
            m.exec(`CREATE TABLE s (id INTEGER PRIMARY KEY, code TEXT UNIQUE ON CONFLICT REPLACE, v TEXT)`);
            m.track('s');
        });
        const dump = () => rows('SELECT * FROM s ORDER BY id');
        w(`INSERT INTO s VALUES (1, 'A', 'x'), (2, 'B', 'y'), (3, 'C', 'z')`);
        w(`UPDATE s SET code = 'T' WHERE id = 1`, `UPDATE s SET code = 'A' WHERE id = 2`, `UPDATE s SET code = 'B' WHERE id = 1`);
        w(`UPDATE s SET v = 'z2' WHERE id = 3`);
        const want = record(db, dump);
        db.compress('strong');
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(rows('SELECT count(*) AS n FROM s')).toBe('[{"n":3}]');
    });

    test('이름이 __proto__ 인 열에도 등급을 줄 수 있다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, "__proto__" TEXT, body TEXT); INSERT INTO docs VALUES (1, 'open', '')`);
            // 객체에 { __proto__: ... } 로 적으면 속성이 아닌 원형을 정하는 문법이 된다. 계산한 키로 적는다.
            m.track('docs', { ['__PROTO__']: 'keep', body: 'weak' });
        }] });
        expect((d.get(`SELECT grades FROM _h_tables WHERE tbl = 'docs'`) as { grades: string }).grades).toBe('{"__proto__":"keep","body":"weak"}');
        w(`UPDATE docs SET "__proto__" = 'review'`);
        const review = db.head;
        w(`UPDATE docs SET "__proto__" = 'approved'`);
        w(`UPDATE docs SET body = 'x'`);
        // keep 열을 바꾼 두 버전은 남고, 뒤의 weak 수정만 합쳐진다.
        expect(db.compress('strong')).toBe(1);
        db.goto(review);
        expect(rows('SELECT "__proto__" AS s FROM docs')).toBe('[{"s":"review"}]');
    });

    test('열 이름이 객체의 기본 속성 이름과 같아도 된다', () => {
        start((m) => {
            m.exec(`CREATE TABLE o (id INTEGER PRIMARY KEY, constructor TEXT, toString TEXT, "__proto__" TEXT, hasOwnProperty TEXT)`);
            m.track('o', { toString: 'weak' as const });
            expect(() => m.track('o', { toString: 'constructor' as 'weak' })).toThrow(HistoryError);
        });
        const dump = () => rows('SELECT constructor AS a, toString AS b, "__proto__" AS c, hasOwnProperty AS d FROM o');
        w(`INSERT INTO o VALUES (1, 'a', 'b', 'c', 'd')`);
        w(`UPDATE o SET toString = 'b2'`);
        w(`UPDATE o SET constructor = 'a2', "__proto__" = 'c2', hasOwnProperty = 'd2'`);
        const want = record(db, dump);
        expect(want.get(db.head)).toBe('[{"a":"a2","b":"b2","c":"c2","d":"d2"}]');
        expect(mismatches(db, dump, want)).toEqual([]);
        // toString 만 weak 이므로 약한 압축은 그 수정 하나만 합친다.
        expect(db.compress('weak')).toBe(1);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('이름이 l, b 인 테이블과 열', () => {
        start((m) => {
            m.exec(`CREATE TABLE l (id INTEGER PRIMARY KEY, l TEXT, b TEXT UNIQUE)`);
            m.exec(`CREATE TABLE b (id INTEGER PRIMARY KEY, value BLOB, log REAL)`);
            m.track('l');
            m.track('b', { value: 'weak' });
        });
        const dump = () => rows('SELECT * FROM l ORDER BY id') + rows('SELECT id, hex(value) AS h, log FROM b ORDER BY id');
        w(`INSERT INTO l VALUES (1, 'x', 'A'), (2, 'y', 'B')`);
        w(`INSERT INTO b VALUES (1, x'00ff', 0.1 + 0.2)`);
        w(`UPDATE l SET b = 'T' WHERE id = 1`, `UPDATE l SET b = 'A' WHERE id = 2`, `UPDATE l SET b = 'B' WHERE id = 1`);
        w(`UPDATE b SET value = x'01'`);
        w(`UPDATE l SET l = 'z' WHERE id = 2`);
        w(`DELETE FROM l WHERE id = 1`);
        const want = record(db, dump);
        expect(mismatches(db, dump, want)).toEqual([]);
        db.compress('strong');
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('기본 키 색인의 정렬 규칙이 열의 정렬 규칙과 달라도 행을 정확히 찾는다', () => {
        start((m) => {
            // 열은 NOCASE 인데 기본 키는 BINARY 다. Report 와 report 는 서로 다른 행이다.
            m.exec(`
                CREATE TABLE docs (space INTEGER, slug TEXT COLLATE NOCASE, body TEXT, PRIMARY KEY (space, slug COLLATE BINARY));
                CREATE TABLE tags (name TEXT COLLATE NOCASE PRIMARY KEY, n INTEGER) WITHOUT ROWID;
                INSERT INTO docs VALUES (1, 'Report', 'a');
            `);
            m.track('docs', { body: 'weak', slug: 'weak' });
            m.track('tags', { n: 'weak' });
        });
        const dump = () => rows('SELECT space, slug, body FROM docs ORDER BY slug COLLATE BINARY') + rows('SELECT * FROM tags');
        const base = db.head;
        w(`INSERT INTO docs VALUES (1, 'report', 'b')`);
        w(`UPDATE docs SET body = 'c' WHERE slug COLLATE BINARY = 'report'`);
        w(`UPDATE docs SET slug = 'REPORT' WHERE slug COLLATE BINARY = 'report'`);
        w(`DELETE FROM docs WHERE slug COLLATE BINARY = 'Report'`);
        // 기본 키도 NOCASE 인 보통의 경우. 대소문자만 바꾼 키 수정도 따라간다.
        w(`INSERT INTO tags VALUES ('Draft', 1)`);
        w(`UPDATE tags SET name = 'draft', n = 2 WHERE name = 'DRAFT'`);
        const want = record(db, dump, base);
        expect(want.get(base)).toBe('[{"space":1,"slug":"Report","body":"a"}][]');
        expect(mismatches(db, dump, want)).toEqual([]);
        db.compress('strong');
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('정렬 규칙이 같다고 보는 값으로 바꾼 수정도 기록한다', () => {
        start((m) => {
            m.exec(`CREATE TABLE c (k TEXT COLLATE NOCASE PRIMARY KEY, a TEXT COLLATE NOCASE, b TEXT COLLATE RTRIM) WITHOUT ROWID`);
            m.track('c');
        });
        const row = () => JSON.stringify(db.all('SELECT k, a, b FROM c'));
        w(`INSERT INTO c VALUES ('key', 'draft', 'x')`);
        w(`UPDATE c SET a = 'Draft'`);
        w(`UPDATE c SET b = 'x '`);
        w(`UPDATE c SET k = 'KEY'`);
        expect(row()).toBe('[{"k":"KEY","a":"Draft","b":"x "}]');
        db.undo();
        expect(row()).toBe('[{"k":"key","a":"Draft","b":"x "}]');
        db.undo();
        expect(row()).toBe('[{"k":"key","a":"Draft","b":"x"}]');
        db.undo();
        expect(row()).toBe('[{"k":"key","a":"draft","b":"x"}]');
        db.goto(db.versions().at(-1)!.id);
        expect(row()).toBe('[{"k":"KEY","a":"Draft","b":"x "}]');

        const want = record(db, row);
        db.compress('strong');
        expect(mismatches(db, row, want)).toEqual([]);
    });

    test('INSERT OR REPLACE 와 연쇄 삭제를 기록한다', () => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON'); // 드라이버마다 기본값이 다르다
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE comments (id TEXT PRIMARY KEY, doc_id INTEGER REFERENCES docs (id) ON DELETE CASCADE, text TEXT);
            `);
            m.track('docs');
            m.track('comments');
        }] });
        w(`INSERT INTO docs VALUES (1, '가'), (2, '나')`, `INSERT INTO comments VALUES ('c1', 1, '좋아요'), ('c2', 1, '굿')`);
        w(`INSERT OR REPLACE INTO docs VALUES (2, '나2')`);
        const ops = (v: number) => db.all<{ tbl: string; op: string }>('SELECT tbl, op FROM _h_log WHERE version = ? ORDER BY id', [v]).map((l) => `${l.tbl}.${l.op}`).join(',');
        expect(ops(db.head)).toBe('docs.d,docs.i');
        w(`DELETE FROM docs WHERE id = 1`);
        expect(ops(db.head)).toBe('comments.d,comments.d,docs.d');
        const dump = () => rows('SELECT * FROM docs ORDER BY id') + rows('SELECT * FROM comments ORDER BY id');
        const want = record(db, dump);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(tree(db)).toBe('1<-0 2<-1 3<-2 4<-3');
    });

    test('두 연결: 오래된 내용으로 저장하는 쓰기를 앱이 막을 수 있고, 현재 위치는 파일에 하나다', () => {
        const tmp = tempDir(), path = tmp.file('docs.db');
        const seed: Migration = (m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT COLLATE NOCASE);
                CREATE TABLE cells (id INTEGER PRIMARY KEY, cell);
                INSERT INTO docs VALUES (1, 'middle');
                INSERT INTO cells VALUES (1, 1);
            `);
            m.track('docs');
            m.track('cells');
        };
        db = openHistory(open(path), { migrations: [seed] });
        const other = openHistory(open(path), { migrations: [seed] });
        const body = (h: History) => h.get<{ body: string }>('SELECT body FROM docs WHERE id = 1')!.body;
        // head 와 내용을 transaction 하나에서 함께 읽는다.
        const read = (h: History) => h.transaction(() => ({ base: h.head, body: body(h) }));
        const save = (h: History, base: number, text: string) => h.transaction(() => {
            if (h.head !== base) throw new Error('오래된 내용');
            h.run('UPDATE docs SET body = ? WHERE id = 1', [text]);
        });
        const saveIfSame = (h: History, seen: string, text: string) =>
            h.run('UPDATE docs SET body = ? WHERE id = 1 AND body COLLATE BINARY IS ?', [text, seen]).changes;
        try {
            const a = read(db), b = read(other);
            // 읽기만 한 transaction 은 버전을 만들지 않는다.
            expect(db.versions()).toHaveLength(1);
            save(db, a.base, 'left ' + a.body);
            expect(() => save(other, b.base, b.body + ' right')).toThrow('오래된 내용');
            // 바뀐 행이 없으면 버전도 생기지 않는다.
            expect(saveIfSame(other, b.body, b.body + ' right')).toBe(0);
            expect(other.versions()).toHaveLength(2);
            expect(body(db)).toBe('left middle');

            const again = read(other);
            save(other, again.base, again.body + ' right');
            expect(body(db)).toBe('left middle right');

            // 한 연결의 되돌리기가 다른 연결이 쓴 버전을 되돌린다.
            expect(db.undo()).toBe(true);
            expect(body(other)).toBe('left middle');
            expect(other.head).toBe(db.head);

            // 읽은 뒤에 다른 연결이 그 버전을 되돌리면 head 가 달라져서 거부한다.
            const draft = read(other);
            expect(db.undo()).toBe(true);
            expect(() => save(other, draft.base, draft.body + '!')).toThrow('오래된 내용');
            expect(body(db)).toBe('middle');

            // 쓴 뒤에 같은 transaction 에서 읽은 head 는 그 쓰기가 만든 버전이다.
            const wrote = other.transaction(() => {
                const before = other.head;
                other.transaction(() => expect(other.head).toBe(before));
                other.run(`UPDATE docs SET body = 'withdrawn' WHERE id = 1`);
                return other.transaction(() => ({ base: other.head, body: body(other) }));
            });
            expect(wrote.base).toBe(other.head);
            expect(db.undo()).toBe(true);
            expect(() => save(other, wrote.base, wrote.body + '!')).toThrow('오래된 내용');
            // 기록하는 테이블을 바꾸지 않은 transaction 안에서는 head 가 그대로다.
            expect(other.transaction(() => (other.run(`UPDATE docs SET body = body WHERE id = 1`), other.head))).toBe(db.head);

            // NOCASE 열에서 대소문자만 바뀌어도 값 비교가 거부한다.
            const seen = body(other);
            db.run(`UPDATE docs SET body = 'MIDDLE' WHERE id = 1`);
            expect(saveIfSame(other, seen, seen + '!')).toBe(0);
            expect(saveIfSame(other, 'MIDDLE', 'MIDDLE!')).toBe(1);

            // U+0000 이 든 글은 BLOB 으로 읽고 비교한다. node:sqlite 는 글로 읽으면 그 앞까지만 돌려준다.
            db.run('UPDATE docs SET body = ? WHERE id = 1', ['middle\0end']);
            const bytes = other.get<{ b: Uint8Array }>('SELECT CAST(body AS BLOB) AS b FROM docs WHERE id = 1')!.b;
            db.run(`UPDATE docs SET body = 'middle' WHERE id = 1`);
            expect(other.run('UPDATE docs SET body = ? WHERE id = 1 AND CAST(body AS BLOB) IS ?', ['x', bytes]).changes).toBe(0);
            db.undo();
            expect(other.run('UPDATE docs SET body = ? WHERE id = 1 AND CAST(body AS BLOB) IS ?', ['x', bytes]).changes).toBe(1);

            // IS 는 정수 1 과 실수 1.0 을 같다고 본다. 라이브러리는 그 수정도 기록한다. 타입도 함께 비교해야 놓치지 않는다.
            const cell = other.get<{ v: number; t: string }>('SELECT cell AS v, typeof(cell) AS t FROM cells WHERE id = 1')!;
            const before = db.head;
            db.run('UPDATE cells SET cell = 1.0 WHERE id = 1');
            expect(db.head).toBeGreaterThan(before);
            expect(other.get('SELECT typeof(cell) AS t FROM cells WHERE id = 1')).toEqual({ t: 'real' });
            expect(other.run('UPDATE cells SET cell = 2 WHERE id = 1 AND cell IS ? AND typeof(cell) = ?', [cell.v, cell.t]).changes).toBe(0);
            expect(other.run('UPDATE cells SET cell = 2 WHERE id = 1 AND cell IS ?', [cell.v]).changes).toBe(1);

            // 글을 바이트가 같은 BLOB 으로 바꾼 수정도 라이브러리는 기록한다. CAST 로 비교하면 저장 타입이 지워져서 같다고 나온다.
            db.run(`UPDATE cells SET cell = 'draft' WHERE id = 1`);
            const text = other.get<{ b: Uint8Array; t: string }>('SELECT CAST(cell AS BLOB) AS b, typeof(cell) AS t FROM cells WHERE id = 1')!;
            const head = db.head;
            db.run(`UPDATE cells SET cell = CAST('draft' AS BLOB) WHERE id = 1`);
            expect(db.head).toBeGreaterThan(head);
            expect(other.run('UPDATE cells SET cell = 3 WHERE id = 1 AND typeof(cell) = ? AND CAST(cell AS BLOB) IS ?', [text.t, text.b]).changes).toBe(0);
            expect(other.run('UPDATE cells SET cell = 3 WHERE id = 1 AND CAST(cell AS BLOB) IS ?', [text.b]).changes).toBe(1);
        }
        finally {
            other.close();
            tmp.remove();
        }
    });

    test('SQLite 가 도중에 트랜잭션을 되돌리면 그 뒤의 문장을 거부한다', () => {
        start((m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'middle')`);
            m.track('docs');
        });
        const failed: unknown[] = [];
        const attempt = (fn: () => unknown) => { try { fn(); } catch (err) { failed.push(err); } };
        // OR ROLLBACK 은 문장만이 아니라 트랜잭션 전체를 끝낸다. 그 뒤의 문장은 트랜잭션 밖에서 바로 커밋된다.
        expect(() => db.transaction(() => {
            db.run(`UPDATE docs SET body = 'first' WHERE id = 1`);
            attempt(() => db.run(`INSERT OR ROLLBACK INTO docs VALUES (1, 'duplicate')`));
            attempt(() => db.run(`UPDATE docs SET body = 'fallback' WHERE id = 1`));
            attempt(() => db.get(`UPDATE docs SET body = 'fallback' WHERE id = 1 RETURNING id`));
            attempt(() => db.all('SELECT * FROM docs'));
        })).toThrow(HistoryError);
        expect(failed).toHaveLength(4);
        for (const err of failed.slice(1)) expect(err).toBeInstanceOf(HistoryError);
        expect(rows('SELECT body FROM docs')).toBe('[{"body":"middle"}]');
        expect(db.versions().map((v) => v.kind)).toEqual(['migration']);

        // 문장만 실패하는 오류는 트랜잭션을 끝내지 않는다.
        db.transaction(() => {
            attempt(() => db.run(`INSERT INTO docs VALUES (1, 'duplicate')`));
            db.run(`UPDATE docs SET body = 'kept' WHERE id = 1`);
        });
        expect(failed).toHaveLength(5);
        expect(rows('SELECT body FROM docs')).toBe('[{"body":"kept"}]');
        expect(db.undo()).toBe(true);
        expect(rows('SELECT body FROM docs')).toBe('[{"body":"middle"}]');
    });

    test('같은 이름의 TEMP 테이블이 있는 연결에서도 파일의 테이블을 옮긴다', () => {
        const d = open();
        // 열 구성이 다른 TEMP 테이블. 스키마 이름이 없는 문장은 이 테이블을 먼저 찾는다.
        d.exec(`CREATE TEMP TABLE docs (id INTEGER PRIMARY KEY, body TEXT, extra TEXT); INSERT INTO temp.docs VALUES (1, 'staged', 'x')`);
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE main.docs (id INTEGER PRIMARY KEY, body TEXT, slug TEXT UNIQUE);
                CREATE TABLE main.audit (n INTEGER PRIMARY KEY, what TEXT);
                CREATE TRIGGER main.user_audit AFTER UPDATE ON docs BEGIN INSERT INTO audit (what) VALUES (new.body); END;
                INSERT INTO main.docs VALUES (1, 'original', 'a'), (2, 'second', 'b');
            `);
            m.track('docs', { body: 'weak' });
        }] });
        const dump = () => rows('SELECT * FROM main.docs ORDER BY id');
        const base = db.head;
        db.run(`UPDATE main.docs SET body = 'published' WHERE id = 1`);
        // 두 행이 UNIQUE 값을 맞바꾼다. 압축한 뒤에는 임시 테이블을 거쳐서 적용한다.
        db.transaction(() => {
            db.run(`UPDATE main.docs SET slug = 'tmp' WHERE id = 1`);
            db.run(`UPDATE main.docs SET slug = 'a' WHERE id = 2`);
            db.run(`UPDATE main.docs SET slug = 'b' WHERE id = 1`);
        });
        db.run(`UPDATE main.docs SET body = 'final' WHERE id = 1`);
        const want = record(db, dump, base);
        expect(want.get(base)).toBe('[{"id":1,"body":"original","slug":"a"},{"id":2,"body":"second","slug":"b"}]');
        expect(mismatches(db, dump, want)).toEqual([]);
        db.compress('strong');
        expect(mismatches(db, dump, want)).toEqual([]);

        expect(rows('SELECT * FROM temp.docs')).toBe('[{"id":1,"body":"staged","extra":"x"}]');
        // 기록 트리거와 사용자 트리거는 이동한 뒤에도 파일에 있다.
        expect(rows(`SELECT count(*) AS n FROM temp.sqlite_master WHERE type = 'trigger'`)).toBe('[{"n":0}]');
        expect(rows(`SELECT count(*) AS n FROM main.sqlite_master WHERE type = 'trigger'`)).toBe('[{"n":4}]');
        const audits = rows('SELECT count(*) AS n FROM main.audit');
        db.goto(base);
        expect(rows('SELECT count(*) AS n FROM main.audit')).toBe(audits);
        db.run(`UPDATE main.docs SET body = 'again' WHERE id = 1`);
        expect(db.undo()).toBe(true);
        expect(dump()).toBe(want.get(base));
    });

    test('기록하지 않는 테이블과의 외래 키를 어기는 이동은 거부한다', () => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);
                CREATE TABLE tags (id INTEGER PRIMARY KEY, doc INTEGER REFERENCES docs (id) ON DELETE CASCADE);
                CREATE TABLE comments (id INTEGER PRIMARY KEY, doc INTEGER NOT NULL REFERENCES DOCS (id) ON DELETE RESTRICT);
                CREATE TABLE authors (id INTEGER PRIMARY KEY);
                CREATE TABLE notes (id INTEGER PRIMARY KEY, author INTEGER REFERENCES authors (id));
            `);
            for (const t of ['docs', 'tags', 'notes']) m.track(t);
        }] });
        const broken = () => rows('PRAGMA foreign_key_check');
        const base = db.head;
        w(`INSERT INTO docs VALUES (1, 'a')`, `INSERT INTO tags VALUES (1, 1)`);
        const made = db.head;

        // 기록하는 테이블끼리의 외래 키는 함께 돌아가므로 이동할 수 있다.
        expect(db.undo()).toBe(true);
        expect(db.redo()).toBe(true);

        // 기록하지 않는 comments 가 문서를 가리키면, 그 문서를 지우는 이동은 거부한다.
        w(`INSERT INTO comments VALUES (1, 1)`);
        expect(db.head).toBe(made);
        const last = () => rows('SELECT last_insert_rowid() AS id');
        const before = last();
        expect(() => db.undo()).toThrow(HistoryError);
        expect(() => db.goto(base)).toThrow(HistoryError);
        expect(db.head).toBe(made);
        // 적용한 뒤에 거부된 이동도 last_insert_rowid() 를 바꾸지 않는다.
        expect(last()).toBe(before);
        expect(rows('SELECT * FROM docs')).toBe('[{"id":1,"body":"a"}]');
        expect(broken()).toBe('[]');
        // 가리키는 행을 지우지 않는 이동은 된다.
        w(`UPDATE docs SET body = 'b' WHERE id = 1`);
        expect(db.undo()).toBe(true);
        w(`DELETE FROM comments`);
        expect(db.undo()).toBe(true);
        expect(db.head).toBe(base);

        // 기록하는 notes 가 기록하지 않는 authors 를 가리킨다. 가리키던 행이 사라졌으면 되살리는 이동을 거부한다.
        w(`INSERT INTO authors VALUES (7)`);
        w(`INSERT INTO notes VALUES (1, 7)`);
        const noted = db.head;
        expect(db.undo()).toBe(true);
        w(`DELETE FROM authors`);
        expect(() => db.goto(noted)).toThrow(HistoryError);
        expect(rows('SELECT * FROM notes')).toBe('[]');
        expect(broken()).toBe('[]');
        // 외래 키 설정은 이동이 실패한 뒤에도 켜져 있다.
        expect(rows('PRAGMA foreign_keys')).toBe('[{"foreign_keys":1}]');
    });

    test('등록한 트리거가 고친 테이블에 걸린 외래 키도 이동 끝에 검사한다', () => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE "Search ""Index""" (doc INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE counts (doc INTEGER PRIMARY KEY);
                CREATE TABLE bookmarks (id INTEGER PRIMARY KEY, doc INTEGER NOT NULL REFERENCES "Search ""Index""" (doc) ON DELETE RESTRICT);
                CREATE TABLE pins (id INTEGER PRIMARY KEY, doc INTEGER NOT NULL REFERENCES counts (doc));
                CREATE TRIGGER index_insert AFTER INSERT ON docs BEGIN INSERT INTO "search ""index""" VALUES (new.id, new.title); END;
                CREATE TRIGGER index_update AFTER UPDATE ON docs BEGIN UPDATE "Search ""Index""" SET title = new.title WHERE doc = new.id; END;
                CREATE TRIGGER index_delete AFTER DELETE ON docs BEGIN DELETE FROM "Search ""Index""" WHERE doc = old.id; END;
                -- 색인 테이블에 건 트리거가 또 다른 테이블을 고친다.
                CREATE TRIGGER count_insert AFTER INSERT ON "Search ""Index""" BEGIN INSERT INTO counts VALUES (new.doc); END;
                CREATE TRIGGER count_delete AFTER DELETE ON "Search ""Index""" BEGIN DELETE FROM counts WHERE doc = old.doc; END;
            `);
            m.track('docs');
            for (const name of ['index_insert', 'index_update', 'index_delete']) m.replayTrigger(name);
        }] });
        const dump = () => rows('SELECT id FROM docs') + rows('SELECT doc FROM "Search ""Index"""') + rows('SELECT doc FROM counts');
        const broken = () => rows('PRAGMA foreign_key_check');
        const base = db.head;
        w(`INSERT INTO docs VALUES (42, 'a')`);
        expect(dump()).toBe('[{"id":42}][{"doc":42}][{"doc":42}]');
        // 외래 키로 이어진 행이 없으면 등록한 트리거가 색인을 함께 되돌린다.
        expect(db.undo()).toBe(true);
        expect(dump()).toBe('[][][]');
        expect(db.redo()).toBe(true);

        // 색인 행을 가리키는 행이 있으면 거부한다.
        w(`INSERT INTO bookmarks VALUES (1, 42)`);
        expect(() => db.undo()).toThrow(HistoryError);
        expect(dump()).toBe('[{"id":42}][{"doc":42}][{"doc":42}]');
        expect(broken()).toBe('[]');
        // 색인 테이블의 트리거가 고친 테이블을 가리키는 행이 있어도 거부한다.
        w(`DELETE FROM bookmarks`);
        w(`INSERT INTO pins VALUES (1, 42)`);
        expect(() => db.goto(base)).toThrow(HistoryError);
        expect(dump()).toBe('[{"id":42}][{"doc":42}][{"doc":42}]');
        expect(broken()).toBe('[]');
        // 제목만 고친 버전은 가리키는 행이 있어도 되돌릴 수 있다.
        w(`UPDATE docs SET title = 'b' WHERE id = 42`);
        expect(db.undo()).toBe(true);
        expect(rows('SELECT title FROM "Search ""Index"""')).toBe('[{"title":"a"}]');
    });

    test('등록한 트리거의 변경이 TEMP 테이블을 거쳐 가도 외래 키를 검사한다', () => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE search_rows (doc INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE card_index (title TEXT PRIMARY KEY);
                CREATE TABLE bookmarks (id INTEGER PRIMARY KEY, title TEXT NOT NULL REFERENCES card_index (title));
                INSERT INTO docs VALUES (1, 'draft');
                INSERT INTO search_rows VALUES (1, 'draft');
                INSERT INTO card_index VALUES ('draft');
                CREATE TRIGGER refresh AFTER UPDATE ON docs BEGIN UPDATE search_rows SET title = new.title WHERE doc = new.id; END;
            `);
            m.track('docs');
            m.replayTrigger('refresh');
        }] });
        // 이 연결에만 있는 대기열. 색인 테이블의 변경이 TEMP 테이블을 거쳐서 파일의 다른 테이블로 간다.
        d.exec(`
            CREATE TEMP TABLE rename_queue (old TEXT, new TEXT);
            CREATE TEMP TRIGGER enqueue AFTER UPDATE ON main.search_rows BEGIN INSERT INTO rename_queue VALUES (old.title, new.title); END;
            CREATE TEMP TRIGGER deliver AFTER INSERT ON rename_queue BEGIN UPDATE card_index SET title = new.new WHERE title = new.old; END;
        `);
        w(`UPDATE docs SET title = 'released' WHERE id = 1`);
        expect(rows('SELECT title FROM card_index')).toBe('[{"title":"released"}]');
        w(`INSERT INTO bookmarks VALUES (1, 'released')`);
        expect(() => db.undo()).toThrow(HistoryError);
        expect(rows('SELECT title FROM card_index')).toBe('[{"title":"released"}]');
        expect(rows('PRAGMA foreign_key_check')).toBe('[]');
    });

    test.each(['pragma_table_xinfo', 'pragma_foreign_key_list', 'pragma_table_info', 'pragma_index_list'])('이름이 %s 인 테이블이 있어도 동작한다', (name) => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [(m) => {
            // SQLite 는 FROM pragma_...( ) 에서 같은 이름의 테이블을 먼저 찾는다.
            m.exec(`
                CREATE TABLE "${name}" (id INTEGER PRIMARY KEY);
                CREATE TABLE docs (id INTEGER PRIMARY KEY, slug TEXT UNIQUE, body TEXT);
                CREATE TABLE comments (id INTEGER PRIMARY KEY, doc INTEGER NOT NULL REFERENCES docs (id));
                INSERT INTO docs VALUES (1, 'a', ''), (2, 'b', '');
            `);
            m.track('docs', { slug: 'weak', body: 'weak' });
            m.track(name);
        }] });
        const dump = () => rows('SELECT id, slug FROM docs ORDER BY id') + rows(`SELECT id FROM "${name}"`);
        const base = db.head;
        w(`UPDATE docs SET slug = 'tmp' WHERE id = 1`, `INSERT INTO "${name}" VALUES (7)`);
        w(`UPDATE docs SET slug = 'a' WHERE id = 2`);
        w(`UPDATE docs SET slug = 'b' WHERE id = 1`);
        w(`INSERT INTO docs VALUES (3, 'c', '')`);
        const want = record(db, dump, base);
        expect(mismatches(db, dump, want)).toEqual([]);
        expect(db.compress('strong')).toBeGreaterThan(0);
        expect(mismatches(db, dump, want)).toEqual([]);
        // 기록하지 않는 comments 가 문서 3 을 가리키면 그 문서의 추가를 되돌릴 수 없다.
        w(`INSERT INTO comments VALUES (1, 3)`);
        expect(() => db.goto(base)).toThrow(HistoryError);
    });

    test('ASCII 가 아닌 글자의 대소문자만 다른 테이블은 다른 테이블로 본다', () => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [(m) => {
            // SQLite 는 ASCII 글자에서만 대소문자를 가리지 않는다. 두 테이블은 서로 다르다.
            m.exec(`
                CREATE TABLE "Éditions" (id INTEGER PRIMARY KEY);
                CREATE TABLE "éditions" (id INTEGER PRIMARY KEY, src INTEGER NOT NULL REFERENCES "Éditions" (id) ON DELETE RESTRICT);
            `);
            m.track('Éditions');
        }] });
        w(`INSERT INTO "Éditions" VALUES (42)`);
        w(`INSERT INTO "éditions" VALUES (1, 42)`);
        expect(() => db.undo()).toThrow(HistoryError);
        expect(rows('PRAGMA foreign_key_check')).toBe('[]');
        expect(rows('SELECT id FROM "Éditions"')).toBe('[{"id":42}]');
    });

    test('기록하는 테이블끼리의 외래 키는 검사하지 않고, 그 버전의 내용을 그대로 되살린다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY);
                CREATE TABLE comments (id INTEGER PRIMARY KEY, doc INTEGER NOT NULL REFERENCES docs (id));
            `);
            m.track('docs');
            m.track('comments');
        }] });
        // 외래 키를 끈 채로 가리킬 문서가 없는 댓글을 커밋한다.
        d.exec('PRAGMA foreign_keys = OFF');
        w(`INSERT INTO comments VALUES (1, 42)`);
        const dangling = db.head;
        d.exec('PRAGMA foreign_keys = ON');
        w(`INSERT INTO docs VALUES (42)`);
        expect(rows('PRAGMA foreign_key_check')).toBe('[]');
        // 되돌리면 댓글만 있던 버전이 그대로 돌아온다. 그 버전에 있던 위반도 함께 돌아온다.
        expect(db.undo()).toBe(true);
        expect(db.head).toBe(dangling);
        expect(db.all('PRAGMA foreign_key_check')).toHaveLength(1);
        expect(db.redo()).toBe(true);
        expect(rows('PRAGMA foreign_key_check')).toBe('[]');
    });

    test.each(['STORED', 'VIRTUAL'])('외래 키가 가리키는 %s 생성 열이 바뀌는 이동도 검사한다', (kind) => {
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT, slug TEXT GENERATED ALWAYS AS (lower(title)) ${kind} UNIQUE);
                CREATE TABLE comments (id INTEGER PRIMARY KEY, slug TEXT REFERENCES docs (slug) ON UPDATE RESTRICT);
                CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
                CREATE TABLE notes (id INTEGER PRIMARY KEY, raw TEXT, author TEXT GENERATED ALWAYS AS (lower(raw)) ${kind} REFERENCES authors (name));
                INSERT INTO docs (id, title, body) VALUES (1, 'Old', '');
                INSERT INTO authors VALUES (1, 'kim'), (2, 'lee');
                INSERT INTO notes (id, raw) VALUES (1, 'Kim');
            `);
            m.track('docs');
            m.track('notes');
        }] });
        const broken = () => rows('PRAGMA foreign_key_check');
        const base = db.head;

        // 기록하는 부모의 생성 열을 기록하지 않는 자식이 가리킨다.
        w(`UPDATE docs SET title = 'New' WHERE id = 1`);
        w(`INSERT INTO comments VALUES (1, 'new')`);
        expect(() => db.undo()).toThrow(HistoryError);
        expect(rows('SELECT slug FROM docs')).toBe('[{"slug":"new"}]');
        // 생성 열이 기대지 않는 열만 고친 버전도 같은 테이블의 수정이므로 검사하고, 어긋나지 않으면 이동한다.
        w(`UPDATE docs SET body = 'b' WHERE id = 1`);
        expect(db.undo()).toBe(true);
        expect(broken()).toBe('[]');

        // 기록하는 자식의 생성 열이 기록하지 않는 부모를 가리킨다.
        w(`UPDATE notes SET raw = 'Lee' WHERE id = 1`);
        w(`DELETE FROM authors WHERE name = 'kim'`);
        expect(() => db.undo()).toThrow(HistoryError);
        expect(rows('SELECT author FROM notes')).toBe('[{"author":"lee"}]');
        expect(broken()).toBe('[]');
        expect(db.head).toBeGreaterThan(base);
    });

    test('열이 한도만큼 있는 테이블과 _h_src 라는 열이 있는 테이블도 합친 버전을 임시 테이블 경로로 이동한다', () => {
        const cells = Array.from({ length: 1999 }, (_, i) => `c${i}`).join(', ');
        start((m) => {
            m.exec(`
                CREATE TABLE wide (id INTEGER PRIMARY KEY ON CONFLICT ABORT, ${cells});
                CREATE TABLE s (id INTEGER PRIMARY KEY, _h_src TEXT, code TEXT UNIQUE ON CONFLICT REPLACE);
                INSERT INTO wide (id, c0, c1998) VALUES (1, 0, 'end');
                INSERT INTO s VALUES (1, 'keep', 'a'), (2, 'other', 'b');
            `);
            m.track('wide');
            m.track('s');
        });
        const base = db.head;
        const state = () => rows('SELECT c0, c1998 FROM wide') + rows('SELECT * FROM s ORDER BY id');
        const before = state();
        w(`UPDATE wide SET c0 = 1`, `UPDATE s SET code = 'x' WHERE id = 1`);
        w(`UPDATE wide SET c0 = 2, c1998 = 'END'`, `UPDATE s SET code = 'a' WHERE id = 2`);
        w(`UPDATE s SET code = 'b' WHERE id = 1`);
        const after = state();
        expect(db.compress('strong')).toBe(2);
        db.goto(base);
        expect(state()).toBe(before);
        expect(db.redo()).toBe(true);
        expect(state()).toBe(after);
        expect(rows(`SELECT name FROM temp.sqlite_master WHERE name LIKE '\\_h\\_hold%' ESCAPE '\\'`)).toBe('[]');
    });

    test('이름 매개변수로 넘긴 U+FEFF 로 시작하는 값도 그대로 묶는다', () => {
        start((m) => {
            m.exec(`CREATE TABLE docs (slug TEXT PRIMARY KEY, body TEXT, raw BLOB)`);
            m.track('docs');
        });
        const slug = '﻿draft';
        // 드라이버마다 이름 매개변수 객체의 키 표기가 다르다.
        const named = (o: Record<string, unknown>) => [isBun ? Object.fromEntries(Object.entries(o).map(([k, v]) => [`$${k}`, v])) : o];
        db.run(`INSERT INTO docs VALUES (?, 'first', NULL)`, [slug]);
        expect(db.run(`UPDATE docs SET body = $body, raw = $raw WHERE slug = $slug`, named({ slug, body: '﻿﻿둘', raw: new Uint8Array([0xEF, 0xBB, 0xBF]) })).changes).toBe(1);
        expect(db.get(`SELECT hex(slug) AS s, hex(body) AS b, hex(raw) AS r FROM docs WHERE slug = $slug`, named({ slug })))
            .toEqual({ s: 'EFBBBF6472616674', b: 'EFBBBFEFBBBFEB9198', r: 'EFBBBF' });
        expect(db.all(`SELECT body FROM docs WHERE slug = $slug AND body = $body`, named({ slug, body: '﻿﻿둘' }))).toHaveLength(1);
        expect(db.undo()).toBe(true);
        expect(db.get(`SELECT body FROM docs WHERE slug = $slug`, named({ slug }))).toEqual({ body: 'first' });
    });

    test.each(['이름', '위치'])('%s 매개변수의 값을 한 번만 읽는다', (kind) => {
        start((m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, '')`);
            m.track('docs');
        });
        // 읽을 때마다 대기열에서 다음 초안을 꺼내는 매개변수다. 두 번 읽으면 두 번째 초안이 저장된다.
        const drafts = ['first', '﻿second', 'third'];
        const next = () => drafts.shift();
        const save = () => (kind === '이름'
            ? db.run(`UPDATE docs SET body = $body WHERE id = 1`, [{ get [isBun ? '$body' : 'body']() { return next(); } }])
            : db.run(`UPDATE docs SET body = ? WHERE id = 1`, Object.defineProperty([null], 0, { get: next })));
        save();
        expect(rows('SELECT body FROM docs')).toBe('[{"body":"first"}]');
        save();
        expect(rows('SELECT hex(body) AS h FROM docs')).toBe('[{"h":"EFBBBF7365636F6E64"}]');
        expect(drafts).toEqual(['third']);
    });

    // bun:sqlite 는 인자 없이 실행한 문장에 앞선 실행의 값을 그대로 둔다.
    test.skipIf(!isBun)('값 없이 실행한 문장에 앞선 실행의 값이 남지 않는다', () => {
        start((m) => {
            m.exec(`CREATE TABLE readings (id INTEGER PRIMARY KEY, value INTEGER, unit TEXT)`);
            m.track('readings');
        });
        const insert = `INSERT INTO readings (value, unit) VALUES (coalesce(?, 10), coalesce(?, '없음'))`;
        db.run(insert, [25, 'kg']);
        db.run(insert);
        db.run(insert, []);
        db.run(insert, [null, 'g']);
        // 이름 매개변수 문장도 같다.
        const named = `INSERT INTO readings (value, unit) VALUES (coalesce($value, 10), coalesce($unit, '없음'))`;
        db.run(named, [{ $value: 7, $unit: 'm' }]);
        db.run(named);
        expect(rows('SELECT value, unit FROM readings ORDER BY id')).toBe(JSON.stringify([
            { value: 25, unit: 'kg' }, { value: 10, unit: '없음' }, { value: 10, unit: '없음' }, { value: 10, unit: 'g' }, { value: 7, unit: 'm' }, { value: 10, unit: '없음' },
        ]));
        // 수가 맞지 않는 인자는 bun 이 거부한다. 그 뒤의 실행에도 값이 남지 않는다.
        expect(() => db.run(insert, [1])).toThrow();
        db.run(insert);
        expect(rows('SELECT value FROM readings ORDER BY id DESC LIMIT 1')).toBe('[{"value":10}]');
    });

    // 식의 깊이 한도는 497개에서, 함수 인자 한도는 1001개에서 걸렸다.
    test.each([101, 499, 1001])('기본 키 열이 %i 개인 테이블도 기록하고 이동하고 압축한다', (width) => {
        const keys = Array.from({ length: width }, (_, i) => `k${i}`);
        start((m) => {
            m.exec(`CREATE TABLE wide (${keys.map((k) => `${k} INTEGER NOT NULL`).join(', ')}, v TEXT, PRIMARY KEY (${keys.join(', ')})) WITHOUT ROWID`);
            m.track('wide');
        });
        const base = db.head;
        const state = () => rows(`SELECT k0, k${width - 1} AS last, v FROM wide ORDER BY k0`);
        const row = (first: number) => `(${[first, ...keys.slice(1).map(() => 0)].join(', ')}, 'v${first}')`;
        const states = [state()];
        const step = (sql: string) => { w(sql); states.push(state()); };
        step(`INSERT INTO wide VALUES ${row(1)}, ${row(2)}`);
        // 묶음으로 나눠 만든 키도 `json_array` 한 번으로 만든 것과 같은 글이다.
        expect(rows(`SELECT pk FROM _h_log ORDER BY id LIMIT 1`)).toBe(JSON.stringify([{ pk: JSON.stringify([1, ...keys.slice(1).map(() => 0)]) }]));
        step(`UPDATE wide SET v = '고침' WHERE k0 = 1`);
        step(`UPDATE wide SET k${width - 1} = 9 WHERE k0 = 2`);
        step(`DELETE FROM wide WHERE k0 = 1`);
        const tip = db.head;
        for (let i = states.length - 1; i > 0; i--) {
            expect(db.undo()).toBe(true);
            expect(state()).toBe(states[i - 1]);
        }
        db.goto(tip);
        expect(state()).toBe(states[states.length - 1]);
        // 기본 키 값이 NULL 이나 실수인 행을 거부하는 검사도 열마다 있다.
        expect(() => db.run(`INSERT INTO wide VALUES (${[1.5, ...keys.slice(1).map(() => 0)].join(', ')}, 'x')`)).toThrow(/기본 키/);
        expect(db.compress('strong')).toBe(3);
        db.goto(base);
        expect(state()).toBe(states[0]);
        db.goto(tip);
        expect(state()).toBe(states[states.length - 1]);
    }, 60_000);

    test('기본 키 열이 SQLite 의 열 한도만큼(1999개) 있는 테이블도 기록하고 되돌린다', () => {
        const keys = Array.from({ length: 1999 }, (_, i) => `k${i}`);
        start((m) => {
            m.exec(`CREATE TABLE wide (${keys.join(', ')}, v, PRIMARY KEY (${keys.join(', ')})) WITHOUT ROWID`);
            m.track('wide');
        });
        const state = () => rows(`SELECT k0, k1998, v FROM wide`);
        w(`INSERT INTO wide VALUES (${keys.map((_, i) => (i % 2 ? `'글${i}'` : `x'${i.toString(16).padStart(4, '0')}'`)).join(', ')}, 1)`);
        const before = state();
        w(`UPDATE wide SET v = 2, k1998 = 'z'`);
        const after = state();
        expect(db.undo()).toBe(true);
        expect(state()).toBe(before);
        expect(db.redo()).toBe(true);
        expect(state()).toBe(after);
    }, 120_000);

    // `UPDATE ... FROM` 은 행을 가리키는 열과 고칠 열을 함께 읽는다. 모든 열을 고치면 그 수가 테이블의 열 수를 넘는다.
    test.each([2, 2000])('열이 %i 개인 테이블의 모든 열을 기본 키까지 고친 수정도 되돌린다', (width) => {
        const cells = Array.from({ length: width - 1 }, (_, i) => `c${i}`);
        start((m) => {
            m.exec(`CREATE TABLE sheet (id INTEGER PRIMARY KEY, ${cells.join(', ')}); INSERT INTO sheet (id) VALUES (1)`);
            m.track('sheet');
        });
        const base = db.head;
        const state = () => rows(`SELECT id, c0, c${width - 2} AS last FROM sheet`);
        const states = [state()];
        const step = (sql: string) => { w(sql); states.push(state()); };
        step(`UPDATE sheet SET ${cells.map((c) => `${c} = 7`).join(', ')}`);
        step(`UPDATE sheet SET id = 2, ${cells.map((c) => `${c} = 8`).join(', ')}`);
        step(`UPDATE sheet SET id = 3, ${cells.map((c) => `${c} = 2.5`).join(', ')}`);
        const tip = db.head;
        expect(new Set(states).size).toBe(states.length);
        for (let i = states.length - 1; i > 0; i--) {
            expect(db.undo()).toBe(true);
            expect(state()).toBe(states[i - 1]);
        }
        db.goto(tip);
        expect(state()).toBe(states[states.length - 1]);
        expect(db.compress('strong')).toBe(2);
        db.goto(base);
        expect(state()).toBe(states[0]);
        db.goto(tip);
        expect(state()).toBe(states[states.length - 1]);
    }, 60_000);

    // bun:sqlite 는 문장에 나온 이름의 자체 속성만 한 번씩 읽는다. 어댑터가 그 사이에서 속성을 더 읽거나 덜 읽으면 안 된다.
    test.skipIf(!isBun)('bun 어댑터는 이름 매개변수 객체에서 문장이 쓰는 속성만 읽는다', () => {
        start((m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT)`);
            m.track('docs');
        });
        const title = (params: object) => (db.get(`SELECT hex($title) AS h`, [params]) as { h: string }).h;
        const draft = '6472616674', marked = `EFBBBF${draft}`;
        // 열거되지 않는 자체 속성도 읽는다.
        expect(title(Object.defineProperty({}, '$title', { value: 'draft' }))).toBe(draft);
        // 문장이 쓰지 않는 속성의 getter 는 실행하지 않는다.
        expect(title({ $title: 'draft', get $body(): string { throw new Error('문장이 쓰지 않는 값을 읽었다'); } })).toBe(draft);
        // 얼린 객체와 클래스 인스턴스의 U+FEFF 로 시작하는 값도 그대로 묶는다.
        expect(title(Object.freeze({ $title: '﻿draft' }))).toBe(marked);
        expect(title(new (class { $title = '﻿draft'; })())).toBe(marked);
        // 물려받은 속성은 bun 이 읽지 않는다. 어댑터도 같다.
        expect(db.get(`SELECT typeof($title) AS t`, [Object.create({ $title: 'draft' })])).toEqual({ t: 'null' });
        // 배열로 넘긴 위치 매개변수와 BLOB 은 그대로다.
        expect(db.get(`SELECT hex(?) AS a, hex(?) AS b`, [['﻿a', new Uint8Array([0xEF, 0xBB, 0xBF])]])).toEqual({ a: 'EFBBBF61', b: 'EFBBBF' });
        expect(db.run(`INSERT INTO docs VALUES ($id, $title)`, [Object.freeze({ $id: 1, $title: '﻿draft' })]).changes).toBe(1);
        expect(rows(`SELECT hex(title) AS h FROM docs`)).toBe(`[{"h":"${marked}"}]`);
    });

    // SQLite 3.50, 3.51 은 UTF-8 글을 UTF-16 으로 바꿀 때 U+FFFE, U+FFFF, 짝이 없는 대리 문자를 다른 글자로 바꾼다.
    test.each(['UTF-16le', 'UTF-16be'])('%s DB 에서 JSON 을 거치지 못하는 글도 그대로 되돌린다', (encoding) => {
        const d = open();
        d.exec(`PRAGMA encoding = '${encoding}'`);
        const hex = (...units: number[]) => units.map((u) => {
            const h = u.toString(16).padStart(4, '0').toUpperCase();
            return encoding === 'UTF-16le' ? h.slice(2) + h.slice(0, 2) : h;
        }).join('');
        const t = (...units: number[]) => `CAST(x'${hex(...units)}' AS TEXT)`;
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`CREATE TABLE docs (k PRIMARY KEY, body TEXT);
                INSERT INTO docs VALUES (${t(0x41, 0xFFFF)}, ${t(0x42, 0xDC00, 0x43)}), ('plain', ${t(0xFFFE)})`);
            m.track('docs');
        }] });
        const state = () => rows(`SELECT typeof(k) AS t, hex(k) AS k, hex(body) AS b FROM docs ORDER BY 1, 2`);
        const base = db.head, states = [state()];
        const step = (sql: string) => { w(sql); states.push(state()); };
        // 키가 그런 글인 행의 다른 열만 고친다. 바뀌기 전 본문도 그런 글이다.
        step(`UPDATE docs SET body = 'edited' WHERE k = ${t(0x41, 0xFFFF)}`);
        // 보통 글 키를 그런 글로 바꾼다.
        step(`UPDATE docs SET k = ${t(0xD800)} WHERE k = 'plain'`);
        // 글 키와 바이트가 같은 BLOB 키는 다른 행이다.
        step(`INSERT INTO docs VALUES (x'${hex(0x41, 0xFFFF)}', ${t(0x41, 0xD83D)})`);
        step(`UPDATE docs SET k = ${t(0x41, 0xFFFE)}, body = ${t(0xFFFF)} WHERE k = ${t(0x41, 0xFFFF)}`);
        step(`DELETE FROM docs WHERE k = ${t(0xD800)}`);
        const tip = db.head;
        expect(new Set(states).size).toBe(states.length);
        const walk = () => {
            for (let i = states.length - 1; i > 0; i--) {
                expect(db.undo()).toBe(true);
                expect(state()).toBe(states[i - 1]);
            }
            for (let i = 1; i < states.length; i++) {
                expect(db.redo()).toBe(true);
                expect(state()).toBe(states[i]);
            }
        };
        walk();
        expect(db.compress('strong')).toBe(4);
        db.goto(base);
        expect(state()).toBe(states[0]);
        db.goto(tip);
        expect(state()).toBe(states[states.length - 1]);
    });
});

// node:sqlite 의 SQLite(3.50)는 UTF-8 을 UTF-16 으로 바꿀 때 U+FFFE, U+FFFF 를 U+FFFD 로 바꾸고, better-sqlite3 의 SQLite(3.54)는
// 그대로 둔다. 한 파일을 두 판이 함께 써도 기록은 같은 표현이어야 한다.
describe.skipIf(isBun).each(['UTF-16le', 'UTF-16be'])('SQLite 판이 다른 두 연결과 %s 파일', (encoding) => {
    const hex = (...units: number[]) => units.map((u) => {
        const h = u.toString(16).padStart(4, '0').toUpperCase();
        return encoding === 'UTF-16le' ? h.slice(2) + h.slice(0, 2) : h;
    }).join('');
    const t = (...units: number[]) => `CAST(x'${hex(...units)}' AS TEXT)`;

    test.each([[0, 1], [1, 0]])('드라이버 %i 가 적은 U+FFFE, U+FFFF 를 드라이버 %i 가 그대로 되돌린다', async (w, r) => {
        const drivers = await testDrivers(), tmp = tempDir();
        const first = drivers[w]!.open(tmp.file('mixed.db'));
        first.exec(`PRAGMA encoding = '${encoding}'`);
        const migrations: Migration[] = [(m) => {
            m.exec(`CREATE TABLE docs (k TEXT PRIMARY KEY, body TEXT);
                INSERT INTO docs VALUES (${t(0x41, 0xFFFF)}, ${t(0xFFFE)}), ('plain', 'p')`);
            m.track('docs');
        }];
        const writer = openHistory(first, { migrations }), reader = openHistory(drivers[r]!.open(tmp.file('mixed.db')), { migrations });
        try {
            const state = () => JSON.stringify(reader.all(`SELECT hex(k) AS k, hex(body) AS b FROM docs ORDER BY 1`));
            const base = writer.head, before = state();
            writer.run(`UPDATE docs SET body = 'one' WHERE k = ${t(0x41, 0xFFFF)}`);
            reader.run(`UPDATE docs SET body = ${t(0x42, 0xFFFF)} WHERE k = ${t(0x41, 0xFFFF)}`);
            writer.run(`UPDATE docs SET k = ${t(0xFFFE, 0x43)} WHERE k = 'plain'`);
            reader.run(`DELETE FROM docs WHERE k = ${t(0xFFFE, 0x43)}`);
            const tip = reader.head, after = state();
            // label 과 저장점 이름도 어느 판이 적고 어느 판이 읽든 같다.
            const name = 'v\uFFFE\uFFFF';
            writer.savePoint(name);
            reader.savePoint(name);
            for (const db of [writer, reader]) expect(db.savePoints().map((s) => s.name)).toEqual([name, name]);
            // 두 판이 같은 행의 키를 같은 글로 적는다.
            expect(writer.get(`SELECT count(DISTINCT pk) AS n FROM _h_log WHERE op = 'u' AND json_type(changes, '$.k') IS NULL`)).toEqual({ n: 1 });
            reader.goto(base);
            expect(state()).toBe(before);
            writer.goto(tip);
            expect(state()).toBe(after);
            expect(writer.compress('strong')).toBe(3);
            reader.goto(base);
            expect(state()).toBe(before);
            writer.goto(tip);
            expect(state()).toBe(after);
        }
        finally {
            writer.close();
            reader.close();
            tmp.remove();
        }
    });
});
