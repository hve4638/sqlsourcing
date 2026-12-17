import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { HistoryError, openHistory, type History, type Migration } from './index';
import { mismatches, record, tempDir, testDrivers } from './test-helpers';

const create: Migration = (m) => {
    m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT)`);
    m.track('docs', { body: 'weak' });
};

describe.each(await testDrivers())('$name', ({ open }) => {
    let db: History;
    const rows = (sql: string) => JSON.stringify(db.all(sql));
    const tmp = tempDir();
    let n = 0;
    const file = () => tmp.file(`m${n++}.db`);
    afterEach(() => { try { db?.close(); } catch { /* 이미 닫았다 */ } });
    afterAll(() => tmp.remove());

    test('마이그레이션은 한 번만 적용하고, 새로 추가한 것만 이어서 적용한다', () => {
        const path = file();
        let calls = 0;
        const counted: Migration = (m) => { calls++; create(m); };
        db = openHistory(open(path), { migrations: [counted] });
        db.run(`INSERT INTO docs VALUES (1, '가', 'a')`);
        db.close();

        db = openHistory(open(path), { migrations: [counted] });
        expect(calls).toBe(1);
        expect(db.versions().map((v) => v.kind)).toEqual(['migration', 'normal']);
        db.close();

        const addColumn: Migration = (m) => {
            m.exec(`ALTER TABLE docs ADD COLUMN author TEXT`);
            m.run(`UPDATE docs SET author = ?`, ['미상']);
            m.track('docs', { body: 'weak', author: 'keep' });
        };
        db = openHistory(open(path), { migrations: [counted, addColumn] });
        expect(calls).toBe(1);
        expect(db.versions().map((v) => v.kind)).toEqual(['migration', 'normal', 'migration']);
        // 마이그레이션 안의 변경은 기록하지 않는다.
        expect(db.get<{ n: number }>('SELECT count(*) AS n FROM _h_log WHERE version = 3')!.n).toBe(0);
        db.run(`UPDATE docs SET author = '김' WHERE id = 1`);
        expect(db.get<{ changes: string; grade: number }>('SELECT changes, grade FROM _h_log ORDER BY id DESC LIMIT 1')).toEqual({ changes: '{"author":["미상","김"]}', grade: 2 });
    });

    test('예전 판이 만든 기록 트리거는 열 때 다시 만들고, 같으면 건드리지 않는다', () => {
        const path = file();
        db = openHistory(open(path), { migrations: [create] });
        db.run(`INSERT INTO docs VALUES (1, '가', 'a')`);
        db.close();

        // 예전 판의 트리거를 흉내 낸다. 수정을 기록하지 않는 정의로 바꿔 둔다.
        const raw = open(path);
        raw.exec(`DROP TRIGGER "_h_docs_u"; CREATE TRIGGER "_h_docs_u" AFTER UPDATE ON docs WHEN 0 BEGIN SELECT 1; END`);
        raw.close();

        const schemaVersion = () => db.get<{ v: number }>('SELECT schema_version AS v FROM pragma_schema_version')!.v;
        db = openHistory(open(path), { migrations: [create] });
        db.run(`UPDATE docs SET title = '나' WHERE id = 1`);
        db.undo();
        expect(rows('SELECT title FROM docs')).toBe('[{"title":"가"}]');
        const rebuilt = schemaVersion();
        db.close();

        // 정의가 같으면 스키마를 다시 쓰지 않는다.
        db = openHistory(open(path), { migrations: [create] });
        expect(schemaVersion()).toBe(rebuilt);
    });

    test('두 연결이 동시에 열어도 마이그레이션은 한 번만 적용한다', () => {
        const path = file();
        const seed: Migration = (m) => {
            create(m);
            m.run(`INSERT INTO docs VALUES (1, '처음', '')`);
        };
        // 첫 연결이 마이그레이션의 쓰기 잠금을 잡기 직전에 둘째 연결이 먼저 적용하고 커밋한다.
        const first = open(path), second = open(path);
        let begins = 0;
        db = openHistory({
            ...first,
            exec(sql) {
                if (sql === 'BEGIN IMMEDIATE' && ++begins === 2) openHistory(second, { migrations: [seed] });
                first.exec(sql);
            },
        }, { migrations: [seed] });
        expect(begins).toBeGreaterThanOrEqual(2);
        expect(rows('SELECT count(*) AS n FROM docs')).toBe('[{"n":1}]');
        expect(db.versions().map((v) => v.kind)).toEqual(['migration']);
        second.close();
    });

    test.each(['WAL', 'DELETE'])('다른 연결이 쓰는 중에도 최신인 파일은 쓰기 잠금 없이 연다 (journal_mode=%s)', (mode) => {
        const path = file();
        const seed: Migration = (m) => {
            create(m);
            m.run(`INSERT INTO docs VALUES (1, '처음', '')`);
        };
        const first = open(path);
        first.exec(`PRAGMA journal_mode = ${mode}`);
        db = openHistory(first, { migrations: [seed] });
        const second = open(path);
        second.exec('PRAGMA busy_timeout = 0');
        const begins: string[] = [];
        const counted = { ...second, exec(sql: string) { if (sql.startsWith('BEGIN')) begins.push(sql); second.exec(sql); } };
        const more: Migration = (m) => m.exec(`ALTER TABLE docs ADD COLUMN note TEXT`);
        const reader = db.transaction(() => {
            db.run(`UPDATE docs SET title = '고침' WHERE id = 1`);
            // 할 일이 있으면 쓰기 잠금이 필요하다. 다른 연결이 쓰는 중이면 SQLite 의 오류가 그대로 나온다.
            expect(() => openHistory(counted, { migrations: [seed, more] })).toThrow(/busy|locked/i);
            begins.length = 0;
            const reader = openHistory(counted, { migrations: [seed] });
            expect(begins).toEqual([]);
            expect(reader.get('SELECT title FROM docs')).toEqual({ title: '처음' });
            expect(reader.head).toBe(1);
            return reader;
        });
        expect(reader.get('SELECT title FROM docs')).toEqual({ title: '고침' });
        expect(reader.undo()).toBe(true);
        expect(rows('SELECT title FROM docs')).toBe('[{"title":"처음"}]');
        // 쓰기가 끝난 뒤에는 남은 마이그레이션을 적용하며 열린다.
        begins.length = 0;
        openHistory(counted, { migrations: [seed, more] });
        expect(begins).toEqual(['BEGIN IMMEDIATE']);
        second.close();
    });

    test('열을 추가한 뒤에 같은 SELECT * 를 다시 실행하면 새 열이 보인다', () => {
        const path = file();
        const more: Migration = (m) => m.exec(`ALTER TABLE docs ADD COLUMN note TEXT DEFAULT '없음'`);
        const d = open(path);
        db = openHistory(d, { migrations: [create] });
        db.run(`INSERT INTO docs VALUES (1, '제목', '본문')`);
        // 같은 문장을 미리 실행해 둔다. bun:sqlite 의 문장은 처음 실행할 때의 열 목록을 계속 쓴다.
        const queries = ['SELECT * FROM docs', 'SELECT docs.*, 1 AS one FROM docs WHERE id = ?', 'SELECT count(*) AS n, max(id * 2) AS m FROM docs'];
        const read = (h: History) => queries.map((sql) => [h.get(sql, sql.includes('?') ? [1] : []), h.all(sql, sql.includes('?') ? [1] : [])]);
        const old = read(db);
        expect(old[0]![0]).toEqual({ id: 1, title: '제목', body: '본문' });
        // 다른 연결이 마이그레이션으로 열을 추가한다.
        const other = openHistory(open(path), { migrations: [create, more] });
        expect(read(db)).toEqual(read(other));
        expect(read(db)[0]![0]).toEqual({ id: 1, title: '제목', body: '본문', note: '없음' });
        // 같은 연결이 마이그레이션으로 열을 추가한다.
        const again = openHistory(d, { migrations: [create, more, (m) => m.exec(`ALTER TABLE docs ADD COLUMN extra INTEGER DEFAULT 7`)] });
        expect(read(again)[0]![0]).toEqual({ id: 1, title: '제목', body: '본문', note: '없음', extra: 7 });
        expect(read(db)).toEqual(read(again));
        expect(read(other)).toEqual(read(again));
        other.close();
    });

    test('열 이름의 표기나 결과 열 이름 설정이 바뀌면 같은 문장의 결과 키도 바뀐다', () => {
        const path = file();
        const d = open(path);
        db = openHistory(d, { migrations: [create] });
        db.run(`INSERT INTO docs VALUES (1, '제목', '본문')`);
        const query = 'SELECT title FROM docs WHERE id = ?';
        const read = (h: History) => [h.get(query, [1]), ...h.all(query, [1])];
        expect(read(db)).toEqual([{ title: '제목' }, { title: '제목' }]);
        // 다른 연결이 마이그레이션으로 열 이름의 대소문자를 바꾼다. 열 수는 그대로다.
        const rename: Migration = (m) => m.exec(`ALTER TABLE docs RENAME COLUMN title TO Title`);
        const other = openHistory(open(path), { migrations: [create, rename] });
        expect(read(db)).toEqual([{ Title: '제목' }, { Title: '제목' }]);
        expect(read(other)).toEqual(read(db));
        // 같은 연결에서 결과 열 이름 설정을 바꾼다.
        db.run('PRAGMA short_column_names = OFF');
        db.run('PRAGMA full_column_names = ON');
        expect(read(db)).toEqual([{ 'docs.Title': '제목' }, { 'docs.Title': '제목' }]);
        // 라이브러리의 조회는 설정과 상관없이 동작한다.
        db.run(`UPDATE docs SET Title = '고침' WHERE id = 1`);
        expect(db.head).toBe(other.head);
        expect(db.undo()).toBe(true);
        expect(read(other)).toEqual([{ Title: '제목' }, { Title: '제목' }]);
        // 마이그레이션 도구의 조회도 같은 길을 지난다.
        let seen: unknown;
        openHistory(d, { migrations: [create, rename, (m) => { seen = m.get(query, [1]); }] });
        expect(seen).toEqual({ 'docs.Title': '제목' });
        other.close();
    });

    test('마이그레이션 도중에 SQLite 가 트랜잭션을 되돌리면 그 뒤의 문장을 거부한다', () => {
        const d = open();
        const seed: Migration = (m) => {
            create(m);
            m.run(`INSERT INTO docs VALUES (1, '처음', '')`);
        };
        openHistory(d, { migrations: [seed] });
        const bad: Migration = (m) => {
            try { m.run(`INSERT OR ROLLBACK INTO docs VALUES (1, '겹침', '')`); }
            catch { /* 무시하고 계속한다 */ }
            m.exec('CREATE TABLE extra (id INTEGER PRIMARY KEY)');
        };
        expect(() => openHistory(d, { migrations: [seed, bad] })).toThrow(HistoryError);
        expect(d.get(`SELECT name FROM sqlite_master WHERE name = 'extra'`)).toBeUndefined();
        db = openHistory(d, { migrations: [seed] });
        expect(db.versions().map((v) => v.kind)).toEqual(['migration']);
    });

    test('비동기 마이그레이션은 거부하고 되돌린다', async () => {
        const d = open();
        let late: unknown;
        const bad: Migration = async (m) => {
            m.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY)`);
            await Promise.resolve();
            // 여기는 openHistory 가 던진 뒤에 실행된다. 도구가 막혀 있어야 한다.
            try { m.exec(`CREATE TABLE b (id INTEGER PRIMARY KEY)`); }
            catch (err) { late = err; }
        };
        expect(() => openHistory(d, { migrations: [bad] })).toThrow(HistoryError);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(late).toBeInstanceOf(HistoryError);

        db = openHistory(d);
        expect(rows(`SELECT name FROM sqlite_master WHERE name IN ('a', 'b')`)).toBe('[]');
        expect(db.versions()).toEqual([]);
    });

    test('거부한 비동기 함수가 나중에 실패해도 처리되지 않은 거부로 남지 않는다', async () => {
        const unhandled: unknown[] = [];
        const listen = (reason: unknown): void => { unhandled.push(reason); };
        process.on('unhandledRejection', listen);
        try {
            const d = open();
            // await 뒤의 m.exec 는 막힌 도구가 던진다. 잡지 않았으므로 함수의 Promise 가 거부된다.
            const bad: Migration = async (m) => {
                await Promise.resolve();
                m.exec(`CREATE TABLE b (id INTEGER PRIMARY KEY)`);
            };
            expect(() => openHistory(d, { migrations: [bad] })).toThrow(HistoryError);
            db = openHistory(d, { migrations: [create] });
            expect(() => db.transaction(async () => {
                await Promise.resolve();
                throw new Error('늦은 오류');
            })).toThrow(HistoryError);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(unhandled).toEqual([]);
        }
        finally { process.off('unhandledRejection', listen); }
    });

    test('테이블과 이름이 같은 트리거가 있어도 기록한다', () => {
        db = openHistory(open(), { migrations: [(m) => {
            m.exec(`
                CREATE TABLE src (id INTEGER PRIMARY KEY);
                CREATE TRIGGER audit AFTER INSERT ON src BEGIN SELECT 1; END;
                CREATE TABLE audit (id INTEGER PRIMARY KEY, note TEXT);
            `);
            m.track('audit');
        }] });
        db.run(`INSERT INTO audit VALUES (1, '가')`);
        db.undo();
        expect(rows('SELECT * FROM audit')).toBe('[]');
        db.redo();
        expect(rows('SELECT * FROM audit')).toBe('[{"id":1,"note":"가"}]');
    });

    test('마이그레이션보다 앞의 버전으로는 갈 수 없다', () => {
        const path = file();
        db = openHistory(open(path), { migrations: [create] });
        db.run(`INSERT INTO docs VALUES (1, '가', 'a')`); // 2
        db.run(`UPDATE docs SET body = 'b' WHERE id = 1`); // 3
        db.close();
        db = openHistory(open(path), { migrations: [create, (m) => m.exec(`ALTER TABLE docs ADD COLUMN author TEXT`)] }); // 4
        db.run(`UPDATE docs SET author = '김' WHERE id = 1`); // 5
        expect(db.undo()).toBe(true);
        expect(db.head).toBe(4);
        expect(db.undo()).toBe(false);
        for (const v of [0, 1, 2, 3]) expect(() => db.goto(v)).toThrow(HistoryError);
        expect(db.head).toBe(4);
        expect(rows('SELECT * FROM docs')).toBe('[{"id":1,"title":"가","body":"b","author":null}]');
        // 압축은 마이그레이션보다 앞의 기록을 건드리지 않는다.
        db.run(`UPDATE docs SET body = 'c' WHERE id = 1`); // 6: 4 에서 새 가지
        db.run(`UPDATE docs SET body = 'd' WHERE id = 1`); // 7
        db.compress('strong');
        expect(db.versions().map((v) => v.id)).toEqual([1, 2, 3, 4, 5, 7]);
        db.goto(5);
        expect(rows('SELECT body, author FROM docs')).toBe('[{"body":"b","author":"김"}]');
    });

    test('기록 형식이 예전 것이면 열 때 올리고, 더 새것이면 열지 않는다', () => {
        const d = open();
        const format = () => (d.get(`SELECT value FROM _h_meta WHERE key = 'format'`) as { value: string }).value;
        openHistory(d, { migrations: [create] });
        const now = format();
        expect(Number(now)).toBeGreaterThanOrEqual(2);
        // 형식 1 로 적힌 파일은 열 때 지금 형식으로 올린다. 형식 1 만 아는 판이 그 뒤에 열지 못하게 하려는 것이다.
        d.run(`UPDATE _h_meta SET value = '1' WHERE key = 'format'`);
        db = openHistory(d, { migrations: [create] });
        expect(format()).toBe(now);
        d.run(`UPDATE _h_meta SET value = ? WHERE key = 'format'`, [String(Number(now) + 1)]);
        expect(() => openHistory(d, { migrations: [create] })).toThrow(HistoryError);
    });

    test('목록보다 마이그레이션을 더 많이 적용한 DB 는 열지 않는다', () => {
        const path = file();
        db = openHistory(open(path), { migrations: [create, (m) => m.exec(`CREATE TABLE extra (id INTEGER PRIMARY KEY)`)] });
        db.close();
        expect(() => openHistory(open(path), { migrations: [create] })).toThrow(HistoryError);
    });

    test('실패한 마이그레이션은 통째로 되돌아간다', () => {
        const path = file();
        db = openHistory(open(path), { migrations: [create] });
        db.run(`INSERT INTO docs VALUES (1, '가', 'a')`);
        db.close();
        const broken: Migration = (m) => {
            m.exec(`ALTER TABLE docs ADD COLUMN author TEXT`);
            m.exec(`CREATE TABLE extra (id INTEGER PRIMARY KEY)`);
            m.track('없는 테이블');
        };
        expect(() => openHistory(open(path), { migrations: [create, broken] })).toThrow(HistoryError);

        db = openHistory(open(path), { migrations: [create] });
        expect(rows(`SELECT name FROM pragma_table_info('docs')`)).toBe('[{"name":"id"},{"name":"title"},{"name":"body"}]');
        expect(db.get(`SELECT 1 FROM sqlite_master WHERE name = 'extra'`)).toBeUndefined();
        expect(db.versions().length).toBe(2);
        // 기록 트리거도 그대로 있어서 쓰기가 기록된다.
        db.run(`UPDATE docs SET body = 'b' WHERE id = 1`);
        expect(db.versions().length).toBe(3);
        db.undo();
        expect(rows('SELECT body FROM docs')).toBe('[{"body":"a"}]');
    });

    test('이름이 json_each 인 테이블이 있으면 마이그레이션이 실패한다', () => {
        const d = open();
        const clash: Migration = (m) => { m.exec('CREATE TABLE "JSON_each" (id INTEGER PRIMARY KEY)'); };
        // 기록하는 테이블이 없으면 상관없다.
        openHistory(d, { migrations: [clash] });
        expect(() => openHistory(d, { migrations: [clash, create] })).toThrow(HistoryError);
        expect(d.get(`SELECT 1 AS x FROM sqlite_master WHERE name = 'docs'`)).toBeUndefined();
    });

    test('기록할 수 없는 테이블은 거부한다', () => {
        const fail = (m: Migration) => expect(() => openHistory(open(), { migrations: [m] })).toThrow(HistoryError);
        fail((m) => { m.exec(`CREATE TABLE nopk (a, b)`); m.track('nopk'); });
        fail((m) => { m.exec(`CREATE VIRTUAL TABLE f USING fts5 (x)`); m.track('f'); });
        fail((m) => { m.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE VIEW v AS SELECT * FROM t`); m.track('v'); });
        fail((m) => { create(m); m.track('docs', { nope: 'weak' }); });
        fail((m) => { create(m); m.replayTrigger('없는 트리거'); });
    });

    test('열 이름의 대소문자만 바꿔도 등급이 남고, 등급을 준 열이 없어지면 마이그레이션이 실패한다', () => {
        const d = open();
        const first: Migration = (m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT, status TEXT); INSERT INTO docs VALUES (1, '', 'open')`);
            // 등급의 열 이름은 대소문자가 달라도 된다.
            m.track('docs', { BODY: 'weak', Status: 'keep' });
        };
        const recase: Migration = (m) => { m.exec('ALTER TABLE docs RENAME COLUMN status TO STATUS'); };
        db = openHistory(d, { migrations: [first, recase] });
        expect(JSON.parse((d.get(`SELECT grades FROM _h_tables WHERE tbl = 'docs'`) as { grades: string }).grades)).toEqual({ body: 'weak', STATUS: 'keep' });
        db.run(`UPDATE docs SET status = 'review'`);
        const review = db.head;
        db.run(`UPDATE docs SET status = 'approved'`);
        db.run(`UPDATE docs SET body = 'x'`);
        // keep 열을 바꾼 버전은 강한 압축에서도 앞 버전과 합쳐지지 않는다. 뒤의 weak 수정만 합쳐진다.
        expect(db.compress('strong')).toBe(1);
        db.goto(review);
        expect(rows('SELECT status FROM docs')).toBe('[{"STATUS":"review"}]');

        // 이름을 아예 바꾸고 track 을 다시 부르지 않으면 실패하고 되돌아간다.
        const rename: Migration = (m) => { m.exec('ALTER TABLE docs RENAME COLUMN STATUS TO state'); };
        expect(() => openHistory(d, { migrations: [first, recase, rename] })).toThrow(HistoryError);
        expect(rows('SELECT status FROM docs')).toBe('[{"STATUS":"review"}]');
        const renameAndTrack: Migration = (m) => {
            m.exec('ALTER TABLE docs RENAME COLUMN STATUS TO state');
            m.track('docs', { body: 'weak', state: 'keep' });
        };
        db = openHistory(d, { migrations: [first, recase, renameAndTrack] });
        expect(rows('SELECT state FROM docs')).toBe('[{"state":"review"}]');
    });

    test('테이블을 지우면 기록을 멈추고, 이름을 바꾸면 다시 등록해야 한다', () => {
        const path = file();
        const two: Migration = (m) => {
            create(m);
            m.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)`);
            m.track('notes');
        };
        db = openHistory(open(path), { migrations: [two] });
        db.run(`INSERT INTO notes VALUES (1, 'x')`);
        db.close();
        db = openHistory(open(path), { migrations: [two, (m) => {
            m.exec(`DROP TABLE notes; ALTER TABLE docs RENAME TO pages`);
            m.track('pages', { body: 'weak' });
        }] });
        expect(rows('SELECT tbl FROM _h_tables')).toBe('[{"tbl":"pages"}]');
        db.run(`INSERT INTO pages VALUES (1, '가', 'a')`);
        db.run(`UPDATE pages SET body = 'b' WHERE id = 1`);
        db.undo();
        expect(rows('SELECT body FROM pages')).toBe('[{"body":"a"}]');
    });

    test('열을 지우고 테이블을 새로 만들어 옮길 수 있다', () => {
        const path = file();
        const base: Migration = (m) => {
            m.exec(`
                CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT, old TEXT);
                CREATE TABLE comments (id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES docs (id), text TEXT);
            `);
            m.track('docs');
            m.track('comments');
        };
        const d = open(path);
        d.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d, { migrations: [base] });
        db.run(`INSERT INTO docs VALUES (1, '가', 'a', 'o')`);
        db.run(`INSERT INTO comments VALUES (1, 1, '댓글')`);
        db.close();

        const rebuild: Migration = (m) => {
            m.exec(`
                ALTER TABLE docs DROP COLUMN old;
                CREATE TABLE docs_new (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT);
                INSERT INTO docs_new SELECT id, title, body FROM docs;
                DROP TABLE docs;
                ALTER TABLE docs_new RENAME TO docs;
            `);
            m.track('docs');
        };
        const d2 = open(path);
        d2.exec('PRAGMA foreign_keys = ON');
        db = openHistory(d2, { migrations: [base, rebuild] });
        expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')!.foreign_keys).toBe(1);
        expect(rows('SELECT * FROM docs')).toBe('[{"id":1,"title":"가","body":"a"}]');
        expect(rows('SELECT * FROM comments')).toBe('[{"id":1,"doc_id":1,"text":"댓글"}]');
        const dump = () => rows('SELECT * FROM docs') + rows('SELECT * FROM comments');
        db.run(`UPDATE docs SET body = 'b' WHERE id = 1`);
        db.run(`DELETE FROM comments WHERE id = 1`);
        const want = record(db, dump, 4);
        expect(mismatches(db, dump, want, 4)).toEqual([]);
        db.close();

        // 외래 키를 어기는 행을 남기는 마이그레이션은 실패한다.
        const d3 = open(path);
        d3.exec('PRAGMA foreign_keys = ON');
        expect(() => openHistory(d3, { migrations: [base, rebuild, (m) => m.exec(`INSERT INTO comments VALUES (9, 99, '부모 없음')`)] })).toThrow(HistoryError);
        d3.close();
    });
});
