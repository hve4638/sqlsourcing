import { afterEach, describe, expect, test } from 'vitest';
import { HistoryError, openHistory, type History, type Migration } from './index';
import { tempDir, testDrivers } from './test-helpers';

const migrations: Migration[] = [
    (m) => {
        m.exec(`
            CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT);
            CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT);
        `);
        m.track('docs', { body: 'weak' });
    },
];

describe.each(await testDrivers())('$name', ({ open }) => {
    let db: History;
    const start = () => (db = openHistory(open(), { migrations }));
    const titles = () => db.all<{ title: string }>('SELECT title FROM docs ORDER BY id').map((r) => r.title).join(',');
    afterEach(() => db?.close());

    test('쓰기 한 번이 버전 하나가 되고, 읽기는 SQL 그대로다', () => {
        start();
        const base = db.head;
        const r = db.run('INSERT INTO docs (title, body) VALUES (?, ?)', ['가', '본문']);
        expect(r.changes).toBe(1);
        expect(Number(r.lastInsertRowid)).toBe(1);
        expect(db.head).toBe(base + 1);
        db.run('INSERT INTO docs (title) VALUES (?), (?)', ['나', '다'], { label: '두 개 추가' });
        expect(db.run(`UPDATE docs SET body = 'x'`).changes).toBe(3);
        expect(db.get<{ n: number }>('SELECT count(*) AS n FROM docs WHERE title >= ?', ['나'])?.n).toBe(2);
        expect(db.get('SELECT 1 FROM docs WHERE id = 99')).toBeUndefined();
        const versions = db.versions();
        expect(versions.map((v) => v.kind)).toEqual(['migration', 'normal', 'normal', 'normal']);
        expect(versions[2]).toMatchObject({ id: base + 2, parent: base + 1, label: '두 개 추가', merged: false });
    });

    test('읽기만 하는 transaction 은 파일을 바꾸지 않는다', () => {
        const tmp = tempDir(), path = tmp.file('watch.db');
        const options = { migrations: [(m: Parameters<Migration>[0]) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT); CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT); INSERT INTO docs VALUES (1, '가')`);
            m.track('docs');
        }] };
        db = openHistory(open(path), options);
        const watcher = open(path);
        try {
            // 다른 연결이 파일을 바꾸면 이 값이 달라진다.
            const version = () => Number((watcher.get('PRAGMA data_version') as { data_version: number | bigint }).data_version);
            const before = version(), ids = db.versions().map((v) => v.id);
            const snapshot = db.transaction(() => ({ head: db.head, title: db.get('SELECT title FROM docs'), versions: db.versions().map((v) => v.id) }));
            expect(snapshot).toEqual({ head: 1, title: { title: '가' }, versions: ids });
            expect(version()).toBe(before);
            // 버전 번호도 쓰지 않는다. 다음 쓰기의 번호가 바로 이어진다.
            db.run(`UPDATE docs SET title = '나'`);
            expect(db.head).toBe(2);
            expect(version()).not.toBe(before);

            // run 을 거치지 않은 쓰기도 그 transaction 의 버전이 된다.
            const result = db.transaction(() => {
                const row = db.get<{ id: number }>(`INSERT INTO docs (title) VALUES ('다') RETURNING id`);
                return { row, head: db.head, versions: db.versions().map((v) => v.id) };
            });
            expect(result).toEqual({ row: { id: 2 }, head: 3, versions: [1, 2, 3] });
            expect(db.versions().map((v) => [v.id, v.kind])).toEqual([[1, 'migration'], [2, 'normal'], [3, 'normal']]);
            expect(db.undo()).toBe(true);
            expect(db.get('SELECT count(*) AS n FROM docs')).toEqual({ n: 1 });
        }
        finally {
            watcher.close();
            tmp.remove();
        }
    });

    test('transaction 안에서 앱의 SQL 이 읽는 changes() 는 직전의 앱 문장을 가리킨다', () => {
        start();
        // AUTOINCREMENT 를 쓰는 TEMP 테이블이 있으면 temp.sqlite_sequence 가 생긴다. 다음 버전 번호는 파일의 것에서 읽어야 한다.
        db.get(`SELECT 1`);
        db.transaction(() => { db.run(`CREATE TEMP TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT)`); db.run(`INSERT INTO outbox (message) VALUES ('a'), ('b'), ('c')`); });
        db.run(`INSERT INTO docs (id, title) VALUES (1, '가'), (2, '나')`);
        const changes = () => Number(db.get<{ n: number | bigint }>('SELECT changes() AS n')!.n);
        const seen = db.transaction(() => {
            // 조건에 맞는 행이 없는 수정. 그 뒤의 문장이 이 결과를 본다.
            db.all(`UPDATE docs SET title = '다' WHERE id = 99 RETURNING id`);
            const none = changes();
            db.run(`INSERT INTO cache SELECT 'saved', 'x' WHERE changes() = 1`);
            db.run(`UPDATE docs SET title = '라'`);
            const two = changes(), head = db.head, listed = db.versions().at(-1)!.id;
            db.run(`INSERT INTO cache SELECT 'both', 'x' WHERE changes() = 2`);
            return { none, two, head, listed };
        });
        expect(seen).toEqual({ none: 0, two: 2, head: db.head, listed: db.head });
        expect(db.all('SELECT k FROM cache')).toEqual([{ k: 'both' }]);
    });

    test('transaction 안에서 읽은 versions 에는 아직 기록이 없는 버전이 없다', () => {
        start();
        db.run(`INSERT INTO docs (title) VALUES ('가')`);
        const before = db.versions().map((v) => v.id);
        // 읽기만 하는 transaction 은 버전을 만들지 않는다. 그 안에서도 보이지 않아야 한다.
        expect(db.transaction(() => db.versions().map((v) => v.id))).toEqual(before);
        expect(db.versions().map((v) => v.id)).toEqual(before);
        // 기록하는 테이블을 바꾼 뒤에는 그 버전이 보이고, head 와 같다.
        const seen = db.transaction(() => {
            const first = db.versions().map((v) => v.id);
            db.run(`INSERT INTO docs (title) VALUES ('나')`);
            return { first, after: db.versions().map((v) => v.id), head: db.head };
        });
        expect(seen.first).toEqual(before);
        expect(seen.after).toEqual([...before, seen.head]);
        expect(db.versions().map((v) => v.id)).toEqual(seen.after);
    });

    test('기록하지 않는 테이블만 바꾸면 버전이 생기지 않는다', () => {
        start();
        const base = db.head;
        db.run(`INSERT INTO cache VALUES ('a', '1')`);
        db.run(`UPDATE docs SET title = 'x' WHERE id = 99`);
        expect(db.head).toBe(base);
        expect(db.get<{ v: string }>(`SELECT v FROM cache`)?.v).toBe('1');
    });

    test('transaction 은 여러 문장을 버전 하나로 묶고, 던지면 모두 되돌린다', () => {
        start();
        const base = db.head;
        const out = db.transaction(() => {
            db.run(`INSERT INTO docs (title) VALUES ('가')`);
            db.transaction(() => db.run(`INSERT INTO docs (title) VALUES ('나')`));
            return db.all<{ id: number }>(`INSERT INTO docs (title) VALUES ('다') RETURNING id`)[0]!.id;
        }, { label: '세 개' });
        expect(out).toBe(3);
        expect(db.head).toBe(base + 1);
        expect(db.get<{ n: number }>('SELECT count(*) AS n FROM _h_log WHERE version = ?', [db.head])?.n).toBe(3);

        expect(() => db.transaction(() => {
            db.run(`INSERT INTO docs (title) VALUES ('라')`);
            db.run(`INSERT INTO cache VALUES ('k', 'v')`);
            throw new Error('중단');
        })).toThrow('중단');
        expect(titles()).toBe('가,나,다');
        expect(db.get('SELECT 1 FROM cache')).toBeUndefined();
        expect(db.head).toBe(base + 1);
        expect(db.versions().length).toBe(2);

        expect(() => db.transaction((async () => { db.run(`INSERT INTO docs (title) VALUES ('마')`); }) as () => unknown)).toThrow(HistoryError);
        expect(titles()).toBe('가,나,다');

        // 안쪽 transaction 이 Promise 를 돌려줘도 던지고, 바깥의 쓰기까지 되돌린다.
        expect(() => db.transaction(() => {
            db.run(`INSERT INTO docs (title) VALUES ('바')`);
            db.transaction((async () => {}) as () => unknown);
        })).toThrow(HistoryError);
        expect(titles()).toBe('가,나,다');
        expect(db.head).toBe(base + 1);
    });

    test('transaction 밖의 읽기 함수로 쓰면 밖의 쓰기로 기록된다', () => {
        start();
        const base = db.head;
        expect(db.all(`INSERT INTO docs (title) VALUES ('가') RETURNING id`)).toEqual([{ id: 1 }]);
        expect(db.head).toBe(base);
        db.run(`INSERT INTO docs (title) VALUES ('나')`);
        expect(db.versions().slice(1).map((v) => v.kind)).toEqual(['external', 'normal']);
        db.undo();
        db.undo();
        expect(titles()).toBe('');
        db.redo();
        expect(titles()).toBe('가');
    });

    test('되돌리기와 다시 실행', () => {
        start();
        const base = db.head;
        for (const t of ['가', '나', '다']) db.run('INSERT INTO docs (title) VALUES (?)', [t]);
        expect(db.undo()).toBe(true);
        expect(db.undo()).toBe(true);
        expect([db.head, titles()]).toEqual([base + 1, '가']);
        expect(db.redo()).toBe(true);
        expect([db.head, titles()]).toEqual([base + 2, '가,나']);
        expect(db.redo()).toBe(true);
        expect(db.redo()).toBe(false);
        expect(titles()).toBe('가,나,다');
        // 마이그레이션 버전보다 앞으로는 못 간다.
        db.goto(base);
        expect(titles()).toBe('');
        expect(db.undo()).toBe(false);
        expect(db.head).toBe(base);
    });

    test('되돌린 뒤에 쓰면 새 가지가 되고, 다시 실행은 떠나온 가지로 간다', () => {
        start();
        const base = db.head;
        for (const t of ['가', '나', '다']) db.run('INSERT INTO docs (title) VALUES (?)', [t]); // base+1..3
        db.goto(base + 1);
        db.run(`INSERT INTO docs (title) VALUES ('라')`); // base+4, 새 가지
        expect(db.versions().find((v) => v.id === base + 4)?.parent).toBe(base + 1);
        expect(titles()).toBe('가,라');

        // 가장 최근 가지로
        db.undo();
        expect(db.head).toBe(base + 1);
        db.redo();
        expect(db.head).toBe(base + 4);

        // 옛 가지의 끝에서 되돌리면 다시 실행이 그 가지로 간다.
        db.goto(base + 3);
        expect(titles()).toBe('가,나,다');
        db.undo();
        db.undo();
        expect(db.head).toBe(base + 1);
        db.redo();
        expect(db.head).toBe(base + 2);
        db.redo();
        expect([db.head, titles()]).toEqual([base + 3, '가,나,다']);
    });

    test('라이브러리의 내부 작업은 last_insert_rowid() 를 바꾸지 않는다', () => {
        start();
        // 값이 2^53 보다 커도 그대로여야 해서 글로 읽는다.
        const last = () => db.get<{ id: string }>('SELECT CAST(last_insert_rowid() AS TEXT) AS id')!.id;
        db.run(`INSERT INTO docs (id, title) VALUES (42, '가')`);
        expect(last()).toBe('42');
        db.run(`INSERT INTO cache VALUES (CAST(last_insert_rowid() AS TEXT), 'v')`);
        expect(db.get('SELECT k FROM cache')).toEqual({ k: '42' });

        // run 이 돌려주는 lastInsertRowid 는 드라이버가 준 값이다. 기본 설정에서는 number 여서 이 크기의 값은 정확하지 않다.
        const big = db.run(`INSERT INTO docs (id, title) VALUES (9007199254740993, '나')`).lastInsertRowid;
        expect(typeof big === 'bigint' ? big : BigInt(big)).not.toBe(9007199254740993n);
        expect(last()).toBe('9007199254740993');
        db.run(`UPDATE docs SET title = '다' WHERE id = 42`);
        db.savePoint('여기');
        db.undo();
        db.redo();
        db.compress('strong');
        expect(last()).toBe('9007199254740993');

        // 이동이 실패해서 되돌아가도 그대로다. ROLLBACK 은 이 값을 되돌리지 않는다.
        expect(() => db.goto(999)).toThrow(HistoryError);
        expect(last()).toBe('9007199254740993');
    });

    test('openHistory 는 연결의 last_insert_rowid() 를 바꾸지 않는다', () => {
        const d = open();
        d.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO docs VALUES (1, '가'), (42, '나')`);
        const last = () => (d.get('SELECT last_insert_rowid() AS id') as { id: number | bigint }).id;
        expect(Number(last())).toBe(42);
        // 처음 열 때는 _h_ 테이블을 만들면서 행을 넣는다.
        openHistory(d);
        expect(Number(last())).toBe(42);
        // 마이그레이션이 행을 넣고, 라이브러리가 버전 행을 넣는다.
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`INSERT INTO docs VALUES (7, '다')`);
            m.track('docs');
        }] });
        expect(Number(last())).toBe(42);
        // 실패한 마이그레이션 뒤에도 그대로다.
        expect(() => openHistory(d, { migrations: [(m) => { m.track('docs'); }, (m) => { m.exec(`INSERT INTO docs VALUES (8, '라')`); m.track('없는 테이블'); }] })).toThrow(HistoryError);
        expect(Number(last())).toBe(42);
    });

    test('읽기만 하는 연결(query_only)로 최신인 파일을 열고 읽을 수 있다', () => {
        const tmp = tempDir(), path = tmp.file('viewer.db');
        const writer = openHistory(open(path), { migrations });
        writer.run(`INSERT INTO docs (title) VALUES ('가')`, [], { label: '첫 글' });
        const point = writer.savePoint('저장');
        const d = open(path);
        d.exec('PRAGMA query_only = ON');
        const total = () => Number((d.get('SELECT total_changes() AS n') as { n: number | bigint }).n);
        expect(total()).toBe(0);
        db = openHistory(d, { migrations });
        // 여는 동안과 읽는 동안에는 TEMP 테이블에도 쓰지 않는다.
        expect(db.head).toBe(writer.head);
        expect(db.get('SELECT title FROM docs')).toEqual({ title: '가' });
        expect(db.versions().at(-1)!.label).toBe('첫 글');
        expect(db.changes(db.head).map((c) => [c.op, c.after['title']])).toEqual([['insert', '가']]);
        expect(db.savePoints()).toEqual([point]);
        expect(total()).toBe(0);
        expect(d.all(`SELECT name FROM temp.sqlite_master`)).toEqual([]);
        // 쓰기는 SQLite 가 거부한다. transaction 은 쓰기 잠금을 잡으므로 읽기만 해도 거부된다.
        expect(() => db.transaction(() => db.get('SELECT count(*) AS n FROM docs'))).toThrow(/readonly|read-only|query_only/i);
        expect(() => db.run(`INSERT INTO docs (title) VALUES ('나')`)).toThrow(/readonly|read-only|query_only/i);
        expect(() => db.undo()).toThrow(/readonly|read-only|query_only/i);
        expect(db.head).toBe(writer.head);
        writer.close();
        tmp.remove();
    });

    test('되돌아간 transaction 안에서 처음 되돌린 last_insert_rowid() 도 그 뒤에 계속 지켜진다', () => {
        const d = open();
        db = openHistory(d, { migrations });
        const last = () => Number((d.get('SELECT last_insert_rowid() AS id') as { id: number | bigint }).id);
        // 연결을 직접 써서, 다음 transaction 이 시작할 때 라이브러리가 그 변경을 버전으로 흡수하게 한다.
        d.exec(`INSERT INTO docs (id, title) VALUES (42, '직접')`);
        expect(last()).toBe(42);
        expect(() => db.transaction(() => { throw new Error('취소'); })).toThrow('취소');
        expect(last()).toBe(42);
        db.run(`UPDATE docs SET title = '고침' WHERE id = 42`);
        expect(last()).toBe(42);
        db.run(`INSERT INTO docs (id, title) VALUES (7, '새 글')`);
        expect(last()).toBe(7);
        expect(db.undo()).toBe(true);
        expect(last()).toBe(7);
    });

    test('저장점을 지울 때도 연결을 직접 써서 생긴 변경을 버전으로 묶는다', () => {
        const d = open();
        db = openHistory(d, { migrations });
        const point = db.savePoint('가져오기 전');
        d.exec(`INSERT INTO docs (id, title) VALUES (42, '가져온 글')`);
        expect(db.head).toBe(point.version);
        db.removeSavePoint(point.id);
        expect(db.savePoints()).toEqual([]);
        const last = db.versions().at(-1)!;
        expect(last).toMatchObject({ parent: point.version, kind: 'external' });
        expect(db.head).toBe(last.id);
        // 버전 행을 넣어도 앱의 last_insert_rowid() 는 그대로다.
        expect(Number((d.get('SELECT last_insert_rowid() AS id') as { id: number | bigint }).id)).toBe(42);
        expect(db.undo()).toBe(true);
        expect(db.all('SELECT id FROM docs')).toEqual([]);
        // 없는 저장점을 지워도 같다.
        d.exec(`INSERT INTO docs (id, title) VALUES (43, '또 가져온 글')`);
        db.removeSavePoint(999);
        expect(db.versions().at(-1)!.kind).toBe('external');
        expect(db.all('SELECT id FROM docs')).toEqual([{ id: 43 }]);
    });

    test('행을 바꾸지 않는 문장의 run 은 changes 가 0 이다', () => {
        const counts: number[] = [];
        db = openHistory(open(), { migrations: [(m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT); CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT)`);
            m.track('docs');
            const run = (sql: string) => counts.push(m.run(sql).changes);
            // SQLite 의 changes() 는 INSERT, UPDATE, DELETE 뒤에만 바뀐다. 그 뒤의 다른 문장이 그 값을 다시 돌려주면 안 된다.
            run(`INSERT INTO docs (title) VALUES ('가'), ('나')`);
            run(`CREATE INDEX IF NOT EXISTS titles ON docs (title)`);
            run(`CREATE INDEX IF NOT EXISTS titles ON docs (title)`);
            run(`PRAGMA user_version = 3`);
            run(`SELECT 1`);
            run(`/* 주석 */ -- 주석\n WITH v (t) AS (VALUES ('다')) INSERT INTO docs (title) SELECT t FROM v`);
            run(`WITH v (t) AS (VALUES ('라')) SELECT t FROM v`);
            run(`  update docs SET body = 'x'`);
            run(`DELETE FROM docs WHERE 0`);
            // FTS5 테이블을 만들 때 SQLite 가 안에서 한 쓰기는 이 문장이 바꾼 행이 아니다.
            run(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_search USING fts5 (title)`);
            run(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_search USING fts5 (title)`);
            run(`CREATE TABLE copy AS SELECT * FROM docs`);
        }] });
        expect(counts).toEqual([2, 0, 0, 0, 0, 1, 0, 3, 0, 0, 0, 0]);
        // 앱의 run 도 같다. 기록 트리거가 바꾼 행은 세지 않는다.
        expect(db.run(`INSERT INTO docs (title) VALUES ('마'), ('바')`).changes).toBe(2);
        expect(db.run(`PRAGMA user_version = 4`).changes).toBe(0);
        expect(db.run(`UPDATE docs SET body = 'y' WHERE id <= 2`).changes).toBe(2);
        expect(db.run(`SELECT count(*) FROM docs`).changes).toBe(0);
        // 문장 앞에 빈 문장, 주석, 낯선 글자가 있어도 쓰기의 changes 는 그대로다. 같은 조건부 수정은 두 번째에 0 이다.
        for (const prefix of [';', ' ;; \n', '/* 저장 */;', '-- 저장\n;\n', '\uFEFF', '(', '']) {
            db.run(`UPDATE docs SET title = '초안' WHERE id = 1`);
            const sql = `${prefix}UPDATE docs SET title = '발행' WHERE id = 1 AND title = '초안'`;
            let counts: number[];
            // SQLite 가 받지 않는 글이면 오류가 나고, 받으면 값이 맞아야 한다.
            try { counts = [db.run(sql).changes, db.run(sql).changes]; }
            catch { continue; }
            expect([prefix, ...counts]).toEqual([prefix, 1, 0]);
        }
    });

    test('없는 버전으로 가면 던지고 아무것도 바뀌지 않는다', () => {
        start();
        db.run(`INSERT INTO docs (title) VALUES ('가')`);
        const head = db.head;
        expect(() => db.goto(999)).toThrow(HistoryError);
        expect(() => db.goto(-1)).toThrow(HistoryError);
        expect(() => db.goto(0)).toThrow(HistoryError);
        expect([db.head, titles()]).toEqual([head, '가']);
        db.run(`INSERT INTO docs (title) VALUES ('나')`);
        expect(titles()).toBe('가,나');
    });

    test('옵션을 읽다가 던져도 다음 호출이 정상이다', () => {
        start();
        db.run(`INSERT INTO docs (title) VALUES ('가')`);
        const head = db.head;
        const bad = { get label(): string { throw new Error('label 을 만들지 못했다'); } };
        expect(() => db.run(`INSERT INTO docs (title) VALUES ('나')`, [], bad)).toThrow('label 을 만들지 못했다');
        expect(() => db.transaction(() => db.run(`INSERT INTO docs (title) VALUES ('다')`), bad)).toThrow('label 을 만들지 못했다');
        expect(db.head).toBe(head);
        expect(db.get('SELECT count(*) AS n FROM docs')).toEqual({ n: 1 });
        // transaction 안에 갇힌 상태로 남지 않는다.
        expect(db.undo()).toBe(true);
        expect(db.redo()).toBe(true);
        db.run(`INSERT INTO docs (title) VALUES ('라')`);
        expect(db.head).toBe(head + 1);
    });

    test('transaction 안에서는 이동할 수 없다', () => {
        start();
        db.run(`INSERT INTO docs (title) VALUES ('가')`);
        expect(() => db.transaction(() => db.undo())).toThrow(HistoryError);
        expect(() => db.transaction(() => db.compress('weak'))).toThrow(HistoryError);
        expect(titles()).toBe('가');
    });

    test.each(['UTF-8', 'UTF-16le', 'UTF-16be'])('label 과 저장점 이름은 넘긴 글 그대로 돌아온다 (%s)', (encoding) => {
        const d = open();
        d.exec(`PRAGMA encoding = '${encoding}'`);
        db = openHistory(d, { migrations: [(m) => {
            m.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT)');
            m.track('docs');
        }] });
        expect((d.get('PRAGMA encoding') as { encoding: string }).encoding).toBe(encoding);
        // node:sqlite 는 글을 U+0000 앞까지만 돌려준다. U+FEFF 로 시작하는 글은 그 문자를 떼고 읽기 쉽다.
        // SQLite 3.50, 3.51 은 UTF-16 DB 에 묶은 글의 U+FFFE, U+FFFF 를 U+FFFD 로 바꾼다.
        const labels = ['draft\0review', '\uFEFFbom', '', '한글 "따옴표" \\ 😀', 'v\uFFFE\uFFFF', '\uFFFF', null];
        for (const label of labels) db.run(`INSERT INTO docs (title) VALUES ('가')`, [], label === null ? undefined : { label });
        expect(db.versions().slice(-labels.length).map((v) => v.label)).toEqual(labels);
        const names = labels.filter((l): l is string => l !== null);
        for (const name of names) expect(db.savePoint(name).name).toBe(name);
        expect(db.savePoints().map((s) => s.name)).toEqual(names);
        // 4바이트 문자의 중간에서 자른 글은 짝이 없는 대리 문자로 끝난다. U+FFFD 로 바꿔서 저장하고, 그 이름을 돌려준다.
        const cut = 'v1📌'.slice(0, 3);
        const point = db.savePoint(cut);
        expect(point.name).toBe('v1\uFFFD');
        expect(db.savePoints().at(-1)).toEqual(point);
        db.run(`INSERT INTO docs (title) VALUES ('나')`, [], { label: cut });
        expect(db.versions().at(-1)!.label).toBe('v1\uFFFD');
    });

    test('이름 붙인 버전', () => {
        start();
        db.run(`INSERT INTO docs (title) VALUES ('가')`);
        const a = db.savePoint('첫 저장');
        db.run(`INSERT INTO docs (title) VALUES ('나')`);
        const b = db.savePoint('둘째');
        expect(a.version).toBe(b.version - 1);
        expect(db.savePoints().map((s) => s.name)).toEqual(['첫 저장', '둘째']);
        db.removeSavePoint(a.id);
        expect(db.savePoints().map((s) => s.id)).toEqual([b.id]);
        db.goto(b.version);
        expect(titles()).toBe('가,나');
    });

    test('파일을 닫았다 열어도 기록이 이어진다', () => {
        const tmp = tempDir();
        try {
            db = openHistory(open(tmp.file('a.db')), { migrations });
            db.run(`INSERT INTO docs (title) VALUES ('가')`);
            db.run(`INSERT INTO docs (title) VALUES ('나')`);
            db.undo();
            const head = db.head;
            db.close();

            db = openHistory(open(tmp.file('a.db')), { migrations });
            expect([db.head, titles()]).toEqual([head, '가']);
            expect(db.versions().length).toBe(3);
            db.redo();
            expect(titles()).toBe('가,나');
        }
        finally {
            tmp.remove();
        }
    });

    test('라이브러리 밖에서 한 쓰기는 다음 쓰기 때 버전 하나로 묶인다', () => {
        const tmp = tempDir();
        try {
            db = openHistory(open(tmp.file('a.db')), { migrations });
            db.run(`INSERT INTO docs (title) VALUES ('가')`);
            const head = db.head;

            const other = open(tmp.file('a.db'));
            other.run(`UPDATE docs SET title = '밖 1' WHERE id = 1`);
            other.run(`INSERT INTO docs (title) VALUES ('밖 2')`);
            other.close();
            expect(db.head).toBe(head);

            db.run(`INSERT INTO docs (title) VALUES ('나')`);
            const versions = db.versions().slice(-2);
            expect(versions.map((v) => v.kind)).toEqual(['external', 'normal']);
            expect(versions[0]!.parent).toBe(head);
            expect(titles()).toBe('밖 1,밖 2,나');
            db.undo();
            expect(titles()).toBe('밖 1,밖 2');
            db.undo();
            expect(titles()).toBe('가');

            // 되돌린 자리에서 밖의 쓰기가 새 가지를 만들면, 다시 실행은 그 가지로 간다.
            const late = open(tmp.file('a.db'));
            late.run(`INSERT INTO docs (title) VALUES ('밖 3')`);
            late.close();
            const tip = db.savePoint('밖').version;
            expect(db.versions().find((v) => v.id === tip)).toMatchObject({ kind: 'external', parent: head });
            db.goto(head);
            expect(db.redo()).toBe(true);
            expect(db.head).toBe(tip);
            expect(titles()).toBe('가,밖 3');
        }
        finally {
            tmp.remove();
        }
    });
});
