// 버전 목록의 범위, 버전이 바꾼 내용, 과거 보기, 압축의 한도, 근거 버전(base), 버전 하나의 취소.

import { afterEach, describe, expect, test, vi } from 'vitest';
import { ConflictError, HistoryError, openHistory, type Change, type Driver, type History, type Migration, type VersionsOptions } from './index';
import { mismatches, record, tempDir, testDrivers } from './test-helpers';

const migrations: Migration[] = [
    (m) => {
        m.exec(`
            CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT, status TEXT);
            CREATE TABLE notes (k TEXT PRIMARY KEY, v);
            CREATE TABLE cells (sheet INTEGER, name BLOB, v, PRIMARY KEY (sheet, name)) WITHOUT ROWID;
            CREATE TABLE odd (id INTEGER PRIMARY KEY, "__proto__" TEXT);
            CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT);
        `);
        m.track('docs', { body: 'weak' });
        m.track('notes');
        m.track('cells');
        m.track('odd');
    },
];

const bytes = (v: unknown): number[] => Array.from(v as Uint8Array);
/** BLOB 을 숫자 배열로 바꿔서 비교하기 쉽게 한다. */
const plain = (changes: Change[]) => changes.map((c) => {
    const row = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? bytes(v) : v]));
    return { table: c.table, op: c.op, key: row(c.key), before: row(c.before), after: row(c.after) };
});
/** 던진 오류를 돌려준다. 던지지 않으면 undefined 다. */
const thrown = (fn: () => unknown): unknown => {
    try { fn(); }
    catch (err) { return err; }
    return undefined;
};

describe.each(await testDrivers())('$name', ({ open }) => {
    let db: History;
    const closing: { close(): void }[] = [], dirs: { remove(): void }[] = [];
    const start = (options = { migrations }) => (db = openHistory(open(), options));
    /** 같은 파일을 여는 연결 둘. */
    const pair = (name: string, options = { migrations }) => {
        const tmp = tempDir(), path = tmp.file(name);
        dirs.push(tmp);
        const alice = openHistory(open(path), options), bob = openHistory(open(path), options);
        closing.push(alice, bob);
        return { alice, bob, path };
    };
    const ids = (o?: VersionsOptions) => db.versions(o).map((v) => v.id);
    const doc = (h: History = db, id = 1) => h.get<{ title: string; body: string; status: string }>('SELECT title, body, status FROM docs WHERE id = ?', [id]);
    const dump = () => JSON.stringify([db.all('SELECT * FROM docs ORDER BY id'), db.all('SELECT k, typeof(v) AS t, quote(v) AS v FROM notes ORDER BY k')]);
    afterEach(() => {
        const mine = db;
        db = undefined as never;
        mine?.close();
        for (const c of closing.splice(0)) c.close();
        for (const d of dirs.splice(0)) d.remove();
    });

    describe('versions 의 범위', () => {
        test('last 와 before 로 최근 것부터 끊어서 읽는다', () => {
            start();
            const m = db.head;
            for (let i = 1; i <= 6; i++) db.run('INSERT INTO docs (title) VALUES (?)', [`t${i}`], { label: `L${i}` });
            expect(ids({ last: 3 })).toEqual([m + 4, m + 5, m + 6]);
            expect(db.versions({ last: 2 }).map((v) => v.label)).toEqual(['L5', 'L6']);
            expect(ids({ last: 3, before: m + 4 })).toEqual([m + 1, m + 2, m + 3]);
            expect(ids({ before: m + 2 })).toEqual([m, m + 1]);
            expect(db.versions({ last: 100 })).toEqual(db.versions());
            expect(ids({ last: 0 })).toEqual([]);
            expect(ids({ before: 0 })).toEqual([]);
        });

        test('pathTo 는 그 버전까지 이어진 버전만 돌려준다', () => {
            start();
            const m = db.head;
            for (let i = 1; i <= 6; i++) db.run('INSERT INTO docs (title) VALUES (?)', [`t${i}`]);
            db.goto(m + 3);
            db.run(`INSERT INTO docs (title) VALUES ('side')`);
            const side = db.head;
            expect(side).toBe(m + 7);
            expect(ids({ pathTo: side })).toEqual([m, m + 1, m + 2, m + 3, side]);
            expect(ids({ pathTo: m + 6 })).toEqual([m, m + 1, m + 2, m + 3, m + 4, m + 5, m + 6]);
            expect(ids({ pathTo: side, last: 2 })).toEqual([m + 3, side]);
            expect(ids({ pathTo: side, before: side, last: 2 })).toEqual([m + 2, m + 3]);
            expect(ids({ pathTo: 0 })).toEqual([]);
            expect(() => db.versions({ pathTo: 99 })).toThrow(HistoryError);
            for (const bad of [-1, 1.5, NaN, Infinity]) {
                expect(() => db.versions({ last: bad })).toThrow(HistoryError);
                expect(() => db.versions({ before: bad })).toThrow(HistoryError);
                expect(() => db.versions({ pathTo: bad })).toThrow(HistoryError);
            }
        });

        test('읽는 도중에 다른 연결이 압축해도 한 시점의 목록을 돌려준다', () => {
            const tmp = tempDir(), path = tmp.file('path.db');
            dirs.push(tmp);
            const first = open(path);
            first.exec('PRAGMA journal_mode = WAL');
            const alice = openHistory(first, { migrations });
            // 버전이 있는지 보는 조회가 끝난 직후에 끼어들 수 있는 연결
            let between: (() => void) | undefined;
            const raw = open(path);
            const bob = openHistory({ ...raw, get: (sql, params) => {
                const row = raw.get(sql, params);
                if (sql.startsWith('SELECT parent FROM _h_versions')) {
                    const run = between;
                    between = undefined;
                    run?.();
                }
                return row;
            } }, { migrations });
            closing.push(alice, bob);
            const root = alice.head;
            alice.run(`INSERT INTO docs (id, body) VALUES (1, 'a')`);
            alice.savePoint('처음');
            alice.run(`UPDATE docs SET body = 'b' WHERE id = 1`);
            const target = alice.head;
            alice.run(`UPDATE docs SET body = 'c' WHERE id = 1`);
            let removed = -1;
            between = () => { removed = alice.compress('weak'); };
            expect(bob.versions({ pathTo: target }).map((v) => v.id)).toEqual([root, root + 1, target]);
            expect(removed).toBe(1);
            expect(() => bob.versions({ pathTo: target })).toThrow(HistoryError);
        });

        test('transaction 안에서는 만들고 있는 버전도 범위에 맞춰 넣는다', () => {
            start();
            const m = db.head;
            db.run(`INSERT INTO docs (title) VALUES ('a')`);
            db.run(`INSERT INTO docs (title) VALUES ('b')`);
            db.undo();
            db.transaction(() => {
                // 아직 쓰지 않았다.
                expect(ids({ last: 1 })).toEqual([m + 2]);
                db.run(`INSERT INTO docs (title) VALUES ('c')`);
                const head = db.head;
                expect(head).toBe(m + 3);
                expect(ids({ last: 2 })).toEqual([m + 2, head]);
                expect(ids({ last: 1 })).toEqual([head]);
                expect(ids({ pathTo: head })).toEqual([m, m + 1, head]);
                expect(ids({ pathTo: head, last: 2 })).toEqual([m + 1, head]);
                expect(ids({ pathTo: m + 2 })).toEqual([m, m + 1, m + 2]);
                expect(ids({ before: head, last: 1 })).toEqual([m + 2]);
                expect(db.versions({ last: 1 })[0]).toMatchObject({ parent: m + 1, kind: 'normal', label: '묶음' });
            }, { label: '묶음' });
            expect(ids({ pathTo: db.head })).toEqual([m, m + 1, m + 3]);
        });
    });

    describe('changes', () => {
        test('추가, 수정, 삭제를 행마다 키와 이전 값, 새 값으로 돌려준다', () => {
            start();
            db.run(`INSERT INTO notes VALUES ('a', 0.1 + 0.2), ('b', x'00ff')`);
            const v1 = db.head;
            expect(plain(db.changes(v1))).toEqual([
                { table: 'notes', op: 'insert', key: { k: 'a' }, before: {}, after: { k: 'a', v: 0.1 + 0.2 } },
                { table: 'notes', op: 'insert', key: { k: 'b' }, before: {}, after: { k: 'b', v: [0, 255] } },
            ]);
            db.run(`UPDATE notes SET k = 'c', v = 7 WHERE k = 'a'`);
            expect(plain(db.changes(db.head))).toEqual([
                { table: 'notes', op: 'update', key: { k: 'a' }, before: { k: 'a', v: 0.1 + 0.2 }, after: { k: 'c', v: 7 } },
            ]);
            db.run(`DELETE FROM notes WHERE k = 'b'`);
            expect(plain(db.changes(db.head))).toEqual([
                { table: 'notes', op: 'delete', key: { k: 'b' }, before: { k: 'b', v: [0, 255] }, after: {} },
            ]);
            db.run(`INSERT INTO cells VALUES (1, x'01ff', NULL)`);
            db.run(`UPDATE cells SET v = '값' WHERE sheet = 1`);
            expect(plain(db.changes(db.head))).toEqual([
                { table: 'cells', op: 'update', key: { sheet: 1, name: [1, 255] }, before: { v: null }, after: { v: '값' } },
            ]);
            expect(db.changes(0)).toEqual([]);
            expect(() => db.changes(99)).toThrow(HistoryError);
            expect(() => db.changes(-1)).toThrow(HistoryError);
            // 읽기만 했다.
            expect(db.head).toBe(v1 + 4);
        });

        test('transaction 안에서는 지금까지 한 변경을 돌려주고, 여러 테이블의 변경이 기록 순서로 온다', () => {
            start();
            db.transaction(() => {
                db.run(`INSERT INTO docs (title) VALUES ('가')`);
                db.run(`INSERT INTO notes VALUES ('n', 1)`);
                expect(db.changes(db.head).map((c) => [c.table, c.op])).toEqual([['docs', 'insert'], ['notes', 'insert']]);
                db.run(`UPDATE docs SET title = '나'`);
                expect(db.changes(db.head)).toHaveLength(3);
            });
            expect(plain(db.changes(db.head))[2]).toEqual({ table: 'docs', op: 'update', key: { id: 1 }, before: { title: '가' }, after: { title: '나' } });
        });

        test('합친 버전은 합친 결과를 돌려준다', () => {
            start();
            db.run(`INSERT INTO docs (title, body) VALUES ('t', 'a')`);
            db.savePoint('처음');
            for (const body of ['b', 'c', 'd']) db.run('UPDATE docs SET body = ?', [body]);
            expect(db.compress('weak')).toBe(2);
            expect(plain(db.changes(db.head))).toEqual([{ table: 'docs', op: 'update', key: { id: 1 }, before: { body: 'a' }, after: { body: 'd' } }]);
        });

        test('읽는 도중에 다른 연결이 압축해도 한 시점의 내용을 돌려준다', () => {
            const tmp = tempDir(), path = tmp.file('snapshot.db');
            dirs.push(tmp);
            const first = open(path);
            first.exec('PRAGMA journal_mode = WAL');
            const alice = openHistory(first, { migrations });
            // 조회 문장 하나가 끝날 때마다 끼어들 수 있는 연결
            let between: (() => void) | undefined;
            const raw = open(path);
            const bob = openHistory({ ...raw, all: (sql, params) => {
                const rows = raw.all(sql, params);
                const run = between;
                between = undefined;
                run?.();
                return rows;
            } }, { migrations });
            closing.push(alice, bob);
            alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', 'draft')`);
            alice.savePoint('처음');
            alice.run(`UPDATE docs SET body = 'first' WHERE id = 1`);
            alice.run(`UPDATE docs SET body = 'second' WHERE id = 1`);
            const tip = alice.head;
            let removed = -1;
            between = () => { removed = alice.compress('weak'); };
            expect(plain(bob.changes(tip))).toEqual([{ table: 'docs', op: 'update', key: { id: 1 }, before: { body: 'first' }, after: { body: 'second' } }]);
            expect(removed).toBe(1);
            expect(plain(bob.changes(tip))).toEqual([{ table: 'docs', op: 'update', key: { id: 1 }, before: { body: 'draft' }, after: { body: 'second' } }]);
        });

        test('이름이 __proto__ 인 열도 자기 속성으로 들어 있다', () => {
            start();
            db.run(`INSERT INTO odd VALUES (1, 'x')`);
            const [c] = db.changes(db.head);
            expect(Object.getOwnPropertyDescriptor(c!.after, '__proto__')?.value).toBe('x');
            expect(Object.keys(c!.after)).toEqual(['id', '__proto__']);
        });

        test('마지막 마이그레이션보다 앞의 버전은 읽지 않는다', () => {
            const tmp = tempDir(), path = tmp.file('floor.db');
            dirs.push(tmp);
            db = openHistory(open(path), { migrations });
            db.run(`INSERT INTO docs (title) VALUES ('a')`);
            const old = db.head;
            db.close();
            db = openHistory(open(path), { migrations: [...migrations, (m) => m.exec('ALTER TABLE docs ADD COLUMN extra TEXT')] });
            const floor = db.head;
            expect(() => db.changes(old)).toThrow(/마이그레이션/);
            expect(db.changes(floor)).toEqual([]);
            db.run(`UPDATE docs SET extra = 'e'`);
            expect(db.changes(db.head)).toHaveLength(1);
        });
    });

    describe('view', () => {
        test('현재 위치를 옮기지 않고 과거의 내용을 읽는다', () => {
            start();
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 'a', 'x')`);
            const v1 = db.head;
            db.run(`UPDATE docs SET title = 'b'`);
            db.run(`INSERT INTO docs (id, title) VALUES (2, 'two')`);
            const head = db.head, versions = db.versions();
            const seen = db.view(v1, () => ({ head: db.head, doc: doc(), n: db.all('SELECT id FROM docs').length, ids: ids(), changes: db.changes(v1).length, points: db.savePoints() }));
            expect(seen).toEqual({ head: v1, doc: { title: 'a', body: 'x', status: null }, n: 1, ids: versions.map((v) => v.id), changes: 1, points: [] });
            expect(db.head).toBe(head);
            expect(doc()?.title).toBe('b');
            expect(db.versions()).toEqual(versions);
            // 처음 상태는 마이그레이션보다 앞이어서 goto 와 같게 거부한다.
            expect(() => db.view(0, () => 1)).toThrow(/마이그레이션/);
            expect(db.view(head, () => doc()?.title)).toBe('b');
            // 번호도 쓰지 않았다. 다음 버전이 바로 이어진다.
            db.run(`UPDATE docs SET title = 'c' WHERE id = 1`);
            expect(db.head).toBe(head + 1);
            expect(db.undo()).toBe(true);
            expect(doc()?.title).toBe('b');
        });

        test('다른 가지와 합친 버전도 보고, 밖의 쓰기를 버전으로 만들지 않는다', () => {
            const raw = open();
            db = openHistory(raw, { migrations });
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 'a', 'x')`);
            db.savePoint('처음');
            for (const body of ['y', 'z']) db.run('UPDATE docs SET body = ?', [body]);
            const main = db.head;
            db.undo();
            db.undo();
            db.run(`UPDATE docs SET title = 'side'`);
            const side = db.head;
            expect(db.compress('weak')).toBe(1);
            expect(db.view(main, () => doc())).toEqual({ title: 'a', body: 'z', status: null });
            expect(doc()).toEqual({ title: 'side', body: 'x', status: null });
            // 연결을 직접 쓴 변경은 아직 버전이 아니다. view 는 그것을 버전으로 남기지 않는다.
            raw.run(`UPDATE docs SET status = 'ext'`);
            const before = ids();
            expect(db.view(main, () => doc())).toEqual({ title: 'a', body: 'z', status: null });
            expect(ids()).toEqual(before);
            expect(db.head).toBe(side);
            expect(doc()?.status).toBe('ext');
            db.run(`UPDATE docs SET body = 'w'`);
            expect(db.versions().slice(-2).map((v) => v.kind)).toEqual(['external', 'normal']);
        });

        test('안에서는 쓰기와 이동을 거부하고, 조회로 한 쓰기는 되돌려진다', () => {
            start();
            db.run(`INSERT INTO docs (id, title) VALUES (1, 'a')`);
            const v1 = db.head;
            db.run(`UPDATE docs SET title = 'b'`);
            const point = db.savePoint('p');
            db.view(v1, () => {
                for (const fn of [
                    () => db.run(`UPDATE docs SET title = 'c'`), () => db.transaction(() => 1), () => db.undo(), () => db.redo(), () => db.goto(0),
                    () => db.revert(v1), () => db.savePoint('q'), () => db.removeSavePoint(point.id), () => db.compress('weak'), () => db.view(0, () => 1),
                ]) {
                    const err = thrown(fn);
                    expect(err).toBeInstanceOf(HistoryError);
                    expect((err as Error).message).toMatch(/view/);
                }
                db.get(`INSERT INTO cache VALUES ('k', 'v') RETURNING k`);
                db.get(`UPDATE docs SET title = 'inside' RETURNING id`);
                expect(doc()?.title).toBe('inside');
            });
            expect(doc()?.title).toBe('b');
            expect(db.get('SELECT 1 AS x FROM cache')).toBeUndefined();
            expect(db.savePoints()).toHaveLength(1);
            // view 가 끝나면 다시 쓸 수 있다.
            db.run(`UPDATE docs SET title = 'c'`);
            expect(db.changes(db.head)).toHaveLength(1);
            expect(() => db.transaction(() => db.view(v1, () => 1))).toThrow(/transaction/);
        });

        test('함수가 던지거나 Promise 를 돌려줘도 원래대로 돌아오고, last_insert_rowid 가 그대로다', () => {
            start();
            db.run(`INSERT INTO docs (id, title) VALUES (7, 'a')`);
            const v1 = db.head;
            db.run(`DELETE FROM docs`);
            db.run(`INSERT INTO docs (id, title) VALUES (42, 'b')`);
            const rowid = () => Number(db.get<{ r: number }>('SELECT last_insert_rowid() AS r')!.r);
            expect(rowid()).toBe(42);
            expect(() => db.view(v1, () => { throw new Error('앱 오류'); })).toThrow('앱 오류');
            expect(() => db.view(v1, (async () => 1) as never)).toThrow(HistoryError);
            expect(() => db.view(99, () => 1)).toThrow(HistoryError);
            expect(db.view(v1, () => db.all<{ id: number }>('SELECT id FROM docs').map((r) => Number(r.id)))).toEqual([7]);
            expect(rowid()).toBe(42);
            expect(db.all<{ id: number }>('SELECT id FROM docs').map((r) => Number(r.id))).toEqual([42]);
            expect(db.undo()).toBe(true);
            expect(db.all('SELECT id FROM docs')).toEqual([]);
        });

        test('묶이지 않은 외부 쓰기가 있어도, 보는 동안의 버전 목록은 밖에서 보는 목록과 같다', () => {
            const tmp = tempDir(), path = tmp.file('pending.db');
            dirs.push(tmp);
            db = openHistory(open(path), { migrations });
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 'old', 'draft')`);
            const v1 = db.head, before = ids();
            const other = open(path);
            closing.push(other);
            other.run(`UPDATE docs SET body = 'imported' WHERE id = 1`);
            // 현재 버전을 볼 때도 외부 쓰기는 되돌려서 보여 준다.
            const seen = db.view(v1, () => ({ ids: ids(), head: db.head, body: doc()?.body, next: thrown(() => db.changes(v1 + 1)) }));
            expect(seen).toMatchObject({ ids: before, head: v1, body: 'draft' });
            expect(seen.next).toBeInstanceOf(HistoryError);
            // 아직 없는 번호는 볼 수 없다.
            expect(() => db.view(v1 + 1, () => 0)).toThrow(HistoryError);
            expect(ids()).toEqual(before);
            expect(doc()?.body).toBe('imported');
            // 외부 쓰기는 다음 쓰기 때 버전 하나가 된다.
            other.run(`UPDATE docs SET title = 'imported' WHERE id = 1`);
            db.savePoint('가져오기 끝');
            expect(db.changes(v1 + 1)).toMatchObject([{ after: { body: 'imported' } }, { after: { title: 'imported' } }]);
        });

        test('보는 동안 다른 연결은 지금 내용을 읽고, 파일은 바뀌지 않는다', () => {
            const tmp = tempDir(), path = tmp.file('view.db');
            dirs.push(tmp);
            const raw = open(path);
            raw.exec('PRAGMA journal_mode = WAL');
            db = openHistory(raw, { migrations });
            db.run(`INSERT INTO docs (id, title) VALUES (1, 'old')`);
            const v1 = db.head;
            db.run(`UPDATE docs SET title = 'new'`);
            const other = open(path);
            closing.push(other);
            other.exec('PRAGMA busy_timeout = 0');
            const version = () => Number((other.get('PRAGMA data_version') as { data_version: number | bigint }).data_version);
            const before = version();
            const seen = db.view(v1, () => {
                const theirs = other.get('SELECT title FROM docs') as { title: string };
                const busy = thrown(() => other.run(`INSERT INTO cache VALUES ('k', 'v')`));
                return { mine: doc()?.title, theirs: theirs.title, busy: String((busy as Error | undefined)?.message) };
            });
            expect(seen.mine).toBe('old');
            expect(seen.theirs).toBe('new');
            expect(seen.busy).toMatch(/locked|busy/i);
            expect(version()).toBe(before);
            // 잠금이 풀렸다.
            expect(other.run(`INSERT INTO cache VALUES ('k', 'v')`).changes).toBe(1);
        });

        test('등록한 트리거가 맞추는 테이블은 보는 동안 그 버전에 맞게 보이고, 끝나면 지금 내용으로 돌아온다', () => {
            const tmp = tempDir(), path = tmp.file('search.db');
            dirs.push(tmp);
            const options = { migrations: [(m: Parameters<Migration>[0]) => {
                m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                    CREATE TABLE search (id INTEGER PRIMARY KEY, title TEXT);
                    CREATE TABLE plain (id INTEGER PRIMARY KEY, note TEXT);
                    CREATE TRIGGER add_title AFTER INSERT ON docs BEGIN INSERT INTO search VALUES (new.id, new.title); END;
                    CREATE TRIGGER sync_title AFTER UPDATE ON docs BEGIN UPDATE search SET title = new.title WHERE id = new.id; END;
                    CREATE TRIGGER drop_title AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END`);
                m.track('docs');
                for (const name of ['add_title', 'sync_title', 'drop_title']) m.replayTrigger(name);
            }] };
            const first = open(path);
            first.exec('PRAGMA journal_mode = WAL');
            db = openHistory(first, options);
            const other = openHistory(open(path), options);
            closing.push(other);
            const found = (h: History) => h.all<{ title: string }>('SELECT title FROM search ORDER BY id').map((r) => r.title);
            db.run(`INSERT INTO docs VALUES (1, 'A')`);
            const old = db.head;
            db.run(`UPDATE docs SET title = 'published' WHERE id = 1`);
            db.run(`INSERT INTO plain VALUES (1, '지금')`);
            const seen = db.view(old, () => ({ inside: found(db), outside: found(other), plain: db.all('SELECT note FROM plain') }));
            expect(seen).toEqual({ inside: ['A'], outside: ['published'], plain: [{ note: '지금' }] });
            expect(found(db)).toEqual(['published']);
            db.run(`UPDATE docs SET title = 'next' WHERE id = 1`);
            expect(found(other)).toEqual(['next']);
        });

        test('사용자 트리거는 보는 동안 실행되지 않고, 끝나면 그대로 남는다', () => {
            db = openHistory(open(), { migrations: [(m) => {
                m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
                    CREATE TABLE audit (id INTEGER PRIMARY KEY, what TEXT);
                    CREATE TRIGGER docs_audit AFTER UPDATE OF title ON docs BEGIN INSERT INTO audit (what) VALUES (old.title || '>' || new.title); END`);
                m.track('docs');
                m.track('audit');
            }] });
            const audit = () => db.all<{ what: string }>('SELECT what FROM audit ORDER BY id').map((r) => r.what);
            db.run(`INSERT INTO docs VALUES (1, 'a')`);
            const v1 = db.head;
            db.run(`UPDATE docs SET title = 'b'`);
            db.run(`UPDATE docs SET title = 'c'`);
            expect(db.view(v1, () => audit())).toEqual([]);
            expect(db.view(v1 + 1, () => audit())).toEqual(['a>b']);
            expect(audit()).toEqual(['a>b', 'b>c']);
            db.run(`UPDATE docs SET title = 'd'`);
            expect(audit()).toEqual(['a>b', 'b>c', 'c>d']);
            expect(db.undo()).toBe(true);
            expect(audit()).toEqual(['a>b', 'b>c']);
        });
    });

    describe('compress 의 maxChanges', () => {
        test('여러 번 나눠서 합쳐도 남은 버전의 내용이 같다', () => {
            start();
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', '0')`);
            for (let i = 1; i <= 40; i++) {
                db.run('UPDATE docs SET body = ? WHERE id = 1', [`b${i}`]);
                if (i % 10 === 0) db.run('UPDATE docs SET title = ? WHERE id = 1', [`t${i}`]);
            }
            const want = record(db, dump);
            const before = db.versions().length;
            let removed = 0, calls = 0;
            for (let n; (n = db.compress('weak', { maxChanges: 6 })) > 0; calls++) {
                // 묶음 하나는 첫 버전과 그 뒤의 버전들이다. 버전마다 변경이 하나여서 한 번에 5개까지 사라진다.
                expect(n).toBeLessThanOrEqual(5);
                removed += n;
            }
            expect(calls).toBeGreaterThan(1);
            expect(db.versions().length).toBe(before - removed);
            expect(mismatches(db, dump, want)).toEqual([]);
            // 한도 없이 합쳐도 더 줄지 않는다. 같은 행의 본문만 고친 버전들이라서 합친 버전의 변경이 하나로 남았다.
            expect(db.compress('weak')).toBe(0);
        });

        test('합친 버전의 변경 수가 한도를 넘지 않고, 한도보다 큰 버전은 그대로 둔다', () => {
            start();
            // 버전마다 새 행을 넣는다. 합친 버전의 변경 수는 합쳐진 버전 수만큼 는다.
            for (let i = 1; i <= 30; i++) db.run('INSERT INTO docs (id, body) VALUES (?, ?)', [i, `b${i}`]);
            db.transaction(() => { for (let i = 100; i < 120; i++) db.run('INSERT INTO docs (id, body) VALUES (?, ?)', [i, 'big']); });
            for (let i = 31; i <= 40; i++) db.run('INSERT INTO docs (id, body) VALUES (?, ?)', [i, `b${i}`]);
            const want = record(db, dump);
            while (db.compress('strong', { maxChanges: 8 }) > 0);
            const sizes = db.versions().filter((v) => v.kind === 'normal').map((v) => db.changes(v.id).length);
            expect(sizes.filter((n) => n === 20)).toHaveLength(1);
            expect(sizes.filter((n) => n !== 20).every((n) => n <= 8)).toBe(true);
            expect(sizes.reduce((a, b) => a + b, 0)).toBe(60);
            expect(sizes.length).toBeLessThan(15);
            expect(mismatches(db, dump, want)).toEqual([]);
            // 한도 없이 부르면 남은 것을 모두 합친다.
            expect(db.compress('strong')).toBeGreaterThan(0);
            expect(db.versions().filter((v) => v.kind === 'normal')).toHaveLength(1);
            expect(mismatches(db, dump, want)).toEqual([]);
        });

        test('olderThan 과 함께 주면 오래된 버전만 나눠서 합치고, 최근 버전은 하나도 줄지 않는다', () => {
            start();
            const t = Date.now(), clock = vi.spyOn(Date, 'now');
            try {
                clock.mockReturnValue(t);
                db.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', '0')`);
                for (let i = 1; i <= 20; i++) db.run('UPDATE docs SET body = ? WHERE id = 1', [`old${i}`]);
                clock.mockReturnValue(t + 700_000);
                for (let i = 1; i <= 20; i++) db.run('UPDATE docs SET body = ? WHERE id = 1', [`new${i}`]);
                const recent = db.versions().filter((v) => v.at === t + 700_000).map((v) => v.id);
                expect(recent).toHaveLength(20);
                const want = record(db, dump);
                clock.mockReturnValue(t + 700_001);
                // 모든 버전이 보존 기간 안에 있으면 합칠 것이 없다.
                expect(db.compress('weak', { olderThan: 800_000, maxChanges: 6 })).toBe(0);
                let removed = 0, calls = 0;
                for (let n; (n = db.compress('weak', { olderThan: 600_000, maxChanges: 6 })) > 0; calls++) removed += n;
                expect(calls).toBeGreaterThan(1);
                // 오래된 21개가 하나로 줄었다. 그 하나는 최근 버전의 부모여서 남는다.
                expect(removed).toBe(20);
                expect(db.versions().filter((v) => v.at === t + 700_000).map((v) => v.id)).toEqual(recent);
                expect(mismatches(db, dump, want)).toEqual([]);
            }
            finally { clock.mockRestore(); }
        });

        test('묶음에서 합칠 수 없는 버전이 걸러져도, 남은 버전은 그 뒤의 버전과 합친다', () => {
            start();
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', '0')`);
            db.savePoint('처음');
            // UTF-8 이 아닌 글이 기본 키인 버전은 합치지 않는다. 한도 2 는 이 버전과 다음 버전을 고르면 다 쓴다.
            db.run(`INSERT INTO notes (k, v) VALUES (CAST(x'80' AS TEXT), 1)`);
            db.run(`UPDATE docs SET body = 'b1' WHERE id = 1`);
            db.run(`UPDATE docs SET body = 'b2' WHERE id = 1`);
            db.run(`UPDATE docs SET title = 'end' WHERE id = 1`);
            const want = record(db, dump);
            expect(db.compress('weak', { maxChanges: 2 })).toBe(1);
            expect(db.compress('weak')).toBe(0);
            expect(mismatches(db, dump, want)).toEqual([]);
        });

        test('maxChanges 는 1 이상의 정수여야 한다', () => {
            start();
            for (const bad of [0, -1, 1.5, NaN]) expect(() => db.compress('weak', { maxChanges: bad })).toThrow(HistoryError);
            expect(db.compress('weak', { maxChanges: 1 })).toBe(0);
        });
    });

    describe('base', () => {
        test('같은 행의 다른 열을 고친 쓰기는 둘 다 남고, 같은 열을 고친 쓰기는 거부한다', () => {
            const { alice, bob } = pair('cells.db');
            alice.run(`INSERT INTO docs (id, title, status) VALUES (1, 't', 's'), (2, 'u', 's')`);
            const base = bob.transaction(() => bob.head);
            alice.run(`UPDATE docs SET title = 'alice' WHERE id = 1`);
            const theirs = alice.head;
            expect(bob.run(`UPDATE docs SET status = 'bob' WHERE id = 1`, [], { base }).changes).toBe(1);
            expect(bob.run(`UPDATE docs SET title = 'bob' WHERE id = 2`, [], { base }).changes).toBe(1);
            const head = bob.head, count = bob.versions().length;
            const err = thrown(() => bob.run(`UPDATE docs SET title = 'bob' WHERE id = 1`, [], { base }));
            expect(err).toBeInstanceOf(ConflictError);
            expect(err).toBeInstanceOf(HistoryError);
            expect(err).toMatchObject({ name: 'ConflictError', version: theirs, table: 'docs' });
            expect(doc(alice)).toEqual({ title: 'alice', body: null, status: 'bob' });
            expect(bob.head).toBe(head);
            expect(bob.versions()).toHaveLength(count);
            // 근거가 지금의 현재 위치면 그대로 쓴다. 바뀐 행이 없는 쓰기도 그대로 지나간다.
            expect(bob.run(`UPDATE docs SET title = 'bob' WHERE id = 1`, [], { base: bob.head }).changes).toBe(1);
            expect(bob.run(`UPDATE docs SET title = 'x' WHERE id = 99`, [], { base }).changes).toBe(0);
        });

        test('되돌려진 버전에서 읽은 내용으로 쓴 것도 가려낸다', () => {
            const { alice, bob } = pair('undone.db');
            alice.run(`INSERT INTO docs (id, title, status) VALUES (1, 't', 's')`);
            alice.run(`UPDATE docs SET title = 'withdrawn' WHERE id = 1`);
            const base = bob.transaction(() => bob.head);
            expect(alice.undo()).toBe(true);
            expect(() => bob.run(`UPDATE docs SET title = 'withdrawn 2' WHERE id = 1`, [], { base })).toThrow(ConflictError);
            expect(bob.run(`UPDATE docs SET status = 'ok' WHERE id = 1`, [], { base }).changes).toBe(1);
            expect(doc(alice)).toEqual({ title: 't', body: null, status: 'ok' });
        });

        test('행을 넣거나 지운 변경은 그 행의 어떤 쓰기와도 겹친다', () => {
            const { alice, bob } = pair('rows.db');
            alice.run(`INSERT INTO docs (id, title) VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd')`);
            const base = bob.head;
            alice.transaction(() => {
                alice.run(`DELETE FROM docs WHERE id = 1`);
                alice.run(`INSERT INTO docs (id, title) VALUES (1, 'again')`);
            });
            alice.run(`DELETE FROM docs WHERE id = 2`);
            alice.run(`UPDATE docs SET status = 'x' WHERE id = 3`);
            // 지웠다가 다시 넣은 행, 지운 키로 다시 넣는 행, 다른 사람이 고친 행의 삭제
            expect(() => bob.run(`UPDATE docs SET status = 'y' WHERE id = 1`, [], { base })).toThrow(ConflictError);
            expect(() => bob.run(`INSERT INTO docs (id, title) VALUES (2, 'back')`, [], { base })).toThrow(ConflictError);
            expect(() => bob.run(`DELETE FROM docs WHERE id = 3`, [], { base })).toThrow(ConflictError);
            expect(bob.run(`DELETE FROM docs WHERE id = 4`, [], { base }).changes).toBe(1);
            expect(bob.run(`INSERT INTO docs (id, title) VALUES (5, 'new')`, [], { base }).changes).toBe(1);
            expect(alice.all<{ id: number }>('SELECT id FROM docs ORDER BY id').map((r) => Number(r.id))).toEqual([1, 3, 5]);
        });

        test('기본 키 값을 바꾼 수정이 끼면 그 테이블의 쓰기를 모두 거부하고, 다른 테이블은 그대로 쓴다', () => {
            const { alice, bob } = pair('rekey.db');
            alice.run(`INSERT INTO notes VALUES ('a', 1), ('b', 2), ('z', 26)`);
            alice.run(`INSERT INTO docs (id, title) VALUES (1, 't')`);
            const base = bob.head;
            alice.run(`UPDATE notes SET k = 'c' WHERE k = 'a'`);
            expect(() => bob.run(`UPDATE notes SET v = 3 WHERE k = 'b'`, [], { base })).toThrow(ConflictError);
            expect(bob.run(`UPDATE docs SET title = 'u' WHERE id = 1`, [], { base }).changes).toBe(1);
            // 이 쓰기가 키를 바꾸는 쪽이어도 같다.
            const later = bob.head;
            alice.run(`UPDATE docs SET status = 's' WHERE id = 1`);
            alice.run(`UPDATE notes SET v = 20 WHERE k = 'b'`);
            expect(() => bob.run(`UPDATE notes SET k = 'y' WHERE k = 'z'`, [], { base: later })).toThrow(ConflictError);
            expect(bob.run(`UPDATE notes SET k = 'y' WHERE k = 'z'`, [], { base: bob.head }).changes).toBe(1);
        });

        test('transaction 은 통째로 되돌리고, 안쪽에는 base 를 줄 수 없다', () => {
            const { alice, bob } = pair('tx.db');
            alice.run(`INSERT INTO docs (id, title, status) VALUES (1, 't', 's'), (2, 'u', 's')`);
            const base = bob.head;
            alice.run(`UPDATE docs SET title = 'alice' WHERE id = 2`);
            const head = bob.head;
            expect(() => bob.transaction(() => {
                bob.run(`INSERT INTO cache VALUES ('k', 'v')`);
                bob.run(`UPDATE docs SET status = 'bob' WHERE id = 1`);
                bob.run(`UPDATE docs SET title = 'bob' WHERE id = 2`);
            }, { base })).toThrow(ConflictError);
            expect(doc(alice)).toEqual({ title: 't', body: null, status: 's' });
            expect(alice.get('SELECT 1 AS x FROM cache')).toBeUndefined();
            expect(bob.head).toBe(head);
            expect(() => bob.transaction(() => bob.run(`UPDATE docs SET status = 'x' WHERE id = 1`, [], { base }))).toThrow(/바깥/);
            expect(() => bob.transaction(() => bob.transaction(() => 1, { base }))).toThrow(HistoryError);
            expect(doc(alice)?.status).toBe('s');
            for (const bad of [-1, 1.5, NaN]) expect(() => bob.run(`UPDATE docs SET status = 'x'`, [], { base: bad })).toThrow(HistoryError);
            expect(doc(alice)?.status).toBe('s');
            // 기록하지 않는 테이블만 바꾼 쓰기는 검사할 기록이 없다.
            expect(bob.run(`INSERT INTO cache VALUES ('k', 'v')`, [], { base }).changes).toBe(1);
            expect(bob.transaction(() => {
                bob.run(`UPDATE docs SET status = 'bob' WHERE id = 1`);
                return bob.run(`UPDATE docs SET status = 'bob' WHERE id = 2`).changes;
            }, { base, label: '둘' })).toBe(1);
            expect(alice.versions({ last: 1 })[0]?.label).toBe('둘');
        });

        test('압축으로 사라진 버전과 마이그레이션보다 앞의 버전은 근거로 쓸 수 없다', () => {
            const { alice, bob, path } = pair('gone.db');
            alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', 'a')`);
            alice.run(`UPDATE docs SET body = 'b'`);
            const kept = bob.head;
            bob.savePoint('읽은 곳');
            alice.run(`UPDATE docs SET body = 'c'`);
            const lost = bob.head;
            alice.run(`UPDATE docs SET body = 'd'`);
            alice.run(`UPDATE docs SET body = 'e'`);
            expect(alice.compress('weak')).toBe(3);
            const gone = thrown(() => bob.run(`UPDATE docs SET status = 's'`, [], { base: lost }));
            expect(gone).toBeInstanceOf(ConflictError);
            expect(gone).toMatchObject({ version: null, table: null });
            // 저장점으로 지킨 버전은 남아 있다. 합친 버전은 body 만 바꿨다.
            expect(bob.run(`UPDATE docs SET status = 's'`, [], { base: kept }).changes).toBe(1);
            expect(() => bob.run(`UPDATE docs SET body = 'f'`, [], { base: kept })).toThrow(ConflictError);
            const old = bob.head;
            alice.close();
            bob.close();
            closing.length = 0;
            db = openHistory(open(path), { migrations: [...migrations, (m) => m.exec('ALTER TABLE docs ADD COLUMN extra TEXT')] });
            expect(thrown(() => db.run(`UPDATE docs SET status = 'x'`, [], { base: old }))).toMatchObject({ name: 'ConflictError', version: null });
            expect(db.run(`UPDATE docs SET status = 'x'`, [], { base: db.head }).changes).toBe(1);
        });

        test('합친 버전은 처음과 끝이 같아진 열을 바꾼 것으로 보지 않는다', () => {
            const { alice, bob } = pair('aba.db');
            alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', 'a')`);
            const base = bob.head;
            alice.savePoint('근거');
            alice.run(`UPDATE docs SET body = 'b', status = 'x'`);
            alice.run(`UPDATE docs SET body = 'a'`);
            alice.run(`UPDATE docs SET status = 'y'`);
            expect(() => bob.run(`UPDATE docs SET body = 'mine'`, [], { base })).toThrow(ConflictError);
            expect(alice.compress('strong')).toBe(2);
            expect(bob.run(`UPDATE docs SET body = 'mine'`, [], { base }).changes).toBe(1);
            expect(() => bob.run(`UPDATE docs SET status = 'mine'`, [], { base })).toThrow(ConflictError);
        });

        test('BLOB 이 든 여러 열 키와 대소문자만 다른 키를 서로 다른 행으로 본다', () => {
            const { alice, bob } = pair('keys.db');
            alice.run(`INSERT INTO cells VALUES (1, x'01', 'a'), (1, x'02', 'b'), (2, x'01', 'c')`);
            alice.run(`INSERT INTO notes VALUES ('k', 1), ('K', 2)`);
            const base = bob.head;
            alice.run(`UPDATE cells SET v = 'A' WHERE sheet = 1 AND name = x'01'`);
            alice.run(`UPDATE notes SET v = 10 WHERE k = 'k'`);
            expect(bob.run(`UPDATE cells SET v = 'B' WHERE sheet = 1 AND name = x'02'`, [], { base }).changes).toBe(1);
            expect(bob.run(`UPDATE cells SET v = 'C' WHERE sheet = 2 AND name = x'01'`, [], { base }).changes).toBe(1);
            expect(bob.run(`UPDATE notes SET v = 20 WHERE k = 'K'`, [], { base }).changes).toBe(1);
            expect(() => bob.run(`UPDATE cells SET v = 'x' WHERE sheet = 1 AND name = x'01'`, [], { base })).toThrow(ConflictError);
            expect(() => bob.run(`UPDATE notes SET v = 30 WHERE k = 'k'`, [], { base })).toThrow(ConflictError);
        });
    });

    describe('revert', () => {
        test('버전 하나의 변경만 취소해서 새 버전으로 남긴다', () => {
            const { alice, bob } = pair('revert.db');
            alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 'p1', 'x'), (3, 'p3', 'x')`);
            alice.run(`UPDATE docs SET body = 'alice' WHERE id = 1`);
            const mine = alice.head;
            bob.run(`UPDATE docs SET body = 'bob' WHERE id = 3`);
            bob.run(`UPDATE docs SET title = 'bob title' WHERE id = 1`);
            const head = alice.head;
            const made = alice.revert(mine, { label: '내 편집 취소' });
            expect(made).toBe(head + 1);
            expect(alice.head).toBe(made);
            expect(doc(bob, 1)).toEqual({ title: 'bob title', body: 'x', status: null });
            expect(doc(bob, 3)?.body).toBe('bob');
            expect(bob.versions({ last: 1 })[0]).toMatchObject({ id: made, parent: head, kind: 'normal', label: '내 편집 취소' });
            expect(plain(bob.changes(made))).toEqual([{ table: 'docs', op: 'update', key: { id: 1 }, before: { body: 'alice' }, after: { body: 'x' } }]);
            // 이미 취소한 버전은 다시 취소할 수 없다. 취소한 버전을 취소하면 되살아난다.
            expect(thrown(() => alice.revert(mine))).toMatchObject({ name: 'ConflictError', version: made, table: 'docs' });
            const again = alice.revert(made);
            expect(doc(bob, 1)?.body).toBe('alice');
            // 취소도 버전이어서 undo 로 되돌린다.
            expect(bob.undo()).toBe(true);
            expect(doc(alice, 1)?.body).toBe('x');
            expect(alice.head).toBe(made);
            expect(again).toBe(made + 1);
        });

        test('lastWrite 는 이 연결의 마지막 쓰기가 만든 버전이고, 다른 연결의 쓰기와 상관없다', () => {
            const { alice, bob } = pair('mine.db');
            expect(alice.lastWrite).toBeNull();
            alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 'A', 'draft')`);
            const first = alice.lastWrite;
            expect(first).toBe(alice.head);
            // 다른 연결이 그 뒤에 써도 내 값은 그대로다.
            bob.run(`UPDATE docs SET title = 'their edit' WHERE id = 1`);
            expect(alice.head).toBe(bob.lastWrite);
            expect(alice.lastWrite).toBe(first);
            // 여러 문장은 버전 하나다. 안에서는 아직 앞의 값이다.
            const inside = alice.transaction(() => {
                alice.run(`UPDATE docs SET body = 'one' WHERE id = 1`);
                alice.run(`UPDATE docs SET body = 'two' WHERE id = 1`);
                return alice.lastWrite;
            }, { label: '둘' });
            expect(inside).toBe(first);
            const mine = alice.lastWrite!;
            expect(alice.versions({ last: 1 })[0]).toMatchObject({ id: mine, label: '둘' });
            // 버전을 만들지 않은 쓰기: 값이 그대로, 기록하지 않는 테이블, 읽기만 한 transaction, 던진 transaction
            bob.run(`UPDATE docs SET title = 'again' WHERE id = 1`);
            for (const write of [
                () => alice.run(`UPDATE docs SET body = 'two' WHERE id = 1`),
                () => alice.run(`INSERT INTO cache VALUES ('k', 'v')`),
                () => alice.transaction(() => alice.get('SELECT 1')),
                () => thrown(() => alice.transaction(() => { alice.run(`UPDATE docs SET body = 'x' WHERE id = 1`); throw new Error('취소'); })),
                () => thrown(() => alice.run(`UPDATE docs SET title = 'stale' WHERE id = 1`, [], { base: mine })),
                () => thrown(() => alice.run(`UPDATE docs SET title = 'bad' WHERE id = 1`, [], { base: -1 })),
                () => thrown(() => alice.view(mine, () => alice.run(`UPDATE docs SET title = 'in view' WHERE id = 1`))),
            ]) {
                alice.run(`UPDATE docs SET status = ifnull(status, '') || 's' WHERE id = 1`);
                expect(alice.lastWrite).toBe(alice.head);
                write();
                expect(alice.lastWrite).toBeNull();
            }
            alice.revert(mine);
            expect(doc(bob)).toMatchObject({ title: 'again', body: 'draft' });
        });

        test('오래 걸린 transaction 의 버전도 커밋한 때부터 olderThan 으로 지켜진다', () => {
            const { alice, bob } = pair('window.db');
            const t = Date.now(), clock = vi.spyOn(Date, 'now');
            try {
                clock.mockReturnValue(t);
                alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 'A', 'draft')`);
                alice.savePoint('처음');
                bob.run(`UPDATE docs SET title = 'earlier' WHERE id = 1`);
                clock.mockReturnValue(t + 700_000);
                alice.transaction(() => {
                    expect(alice.versions({ last: 1 })[0]?.at).toBe(t);
                    alice.run(`UPDATE docs SET body = 'imported' WHERE id = 1`);
                    // 함수가 도는 동안 11분이 지난다.
                    clock.mockReturnValue(t + 1_360_000);
                    expect(alice.versions({ last: 1 })[0]?.at).toBe(t + 1_360_000);
                });
                const imported = alice.lastWrite!;
                expect(bob.versions({ last: 1 })[0]).toMatchObject({ id: imported, at: t + 1_360_000 });
                clock.mockReturnValue(t + 1_360_001);
                expect(bob.compress('strong', { olderThan: 600_000 })).toBe(0);
                // 취소가 만든 버전의 시각도 그 버전을 확정한 때다.
                const undone = alice.revert(imported);
                expect(bob.versions({ last: 1 })[0]).toMatchObject({ id: undone, at: t + 1_360_001 });
                expect(doc(bob)).toMatchObject({ title: 'earlier', body: 'draft' });
            }
            finally { clock.mockRestore(); }
        });

        test('뒤의 버전이 같은 곳을 바꿨으면 취소하지 않는다', () => {
            start();
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', 'a')`);
            db.run(`UPDATE docs SET body = 'b' WHERE id = 1`);
            const edit = db.head;
            db.run(`INSERT INTO docs (id, title) VALUES (2, 'two')`);
            const added = db.head;
            db.run(`DELETE FROM docs WHERE id = 1`);
            const removed = db.head;
            db.run(`UPDATE docs SET status = 's' WHERE id = 2`);
            const before = dump(), head = db.head;
            expect(thrown(() => db.revert(edit))).toMatchObject({ name: 'ConflictError', version: removed });
            expect(thrown(() => db.revert(added))).toMatchObject({ name: 'ConflictError', version: head });
            expect(dump()).toBe(before);
            expect(db.head).toBe(head);
            // 지운 행을 되살린다. 그 뒤에는 같은 키를 다시 넣은 버전이 있어서 수정을 취소할 수 없다.
            const restored = db.revert(removed);
            expect(doc()).toEqual({ title: 't', body: 'b', status: null });
            // 겹친 버전이 여럿이면 그중 하나를 알려 준다.
            const err = thrown(() => db.revert(edit)) as ConflictError;
            expect(err).toBeInstanceOf(ConflictError);
            expect([removed, restored]).toContain(err.version);
        });

        test('추가와 삭제를 취소하고 값의 타입을 그대로 되살린다', () => {
            start();
            db.run(`INSERT INTO notes VALUES ('r', 0.1 + 0.2), ('b', x'00ff'), ('i', 9007199254740993), ('t', '1.0')`);
            const before = dump();
            db.run(`DELETE FROM notes`);
            const cleared = db.head;
            db.run(`INSERT INTO notes VALUES ('new', 1)`);
            const added = db.head;
            db.revert(cleared);
            db.revert(added);
            expect(dump()).toBe(before);
        });

        test('취소할 수 없는 버전은 HistoryError 다', () => {
            start();
            const m = db.head;
            db.run(`INSERT INTO docs (id, title) VALUES (1, 'a')`);
            const first = db.head;
            db.run(`UPDATE docs SET title = 'b'`);
            const undone = db.head;
            db.undo();
            db.run(`UPDATE docs SET status = 's'`);
            for (const v of [0, m, undone, 99]) {
                const err = thrown(() => db.revert(v));
                expect(err).toBeInstanceOf(HistoryError);
                expect(err).not.toBeInstanceOf(ConflictError);
            }
            expect(() => db.revert(1.5)).toThrow(HistoryError);
            expect(() => db.transaction(() => db.revert(first))).toThrow(/transaction/);
            expect(doc()).toEqual({ title: 'a', body: null, status: 's' });
        });

        test('외래 키를 어기게 되는 취소는 거부한다', () => {
            const fk: Migration[] = [(m) => {
                m.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
                    CREATE TABLE child (id INTEGER PRIMARY KEY, p INTEGER REFERENCES parent (id), note TEXT)`);
                m.track('parent');
                m.track('child');
            }];
            const raw = open();
            raw.exec('PRAGMA foreign_keys = ON');
            db = openHistory(raw, { migrations: fk });
            const count = () => db.all('SELECT id FROM parent UNION ALL SELECT id FROM child').length;
            db.run(`INSERT INTO parent VALUES (1, 'p')`);
            const parent = db.head;
            db.run(`INSERT INTO child VALUES (1, 1, 'c')`);
            const child = db.head;
            // 부모를 넣은 버전을 취소하면 뒤에 넣은 자식이 가리킬 곳이 없다.
            const err = thrown(() => db.revert(parent));
            expect(err).toMatchObject({ name: 'ConflictError', version: null, table: 'child' });
            expect(count()).toBe(2);
            expect(db.head).toBe(child);
            // 자식을 지운 버전을 취소하면, 그 뒤에 부모가 지워졌으므로 되살린 자식이 가리킬 곳이 없다.
            db.run(`DELETE FROM child`);
            const emptied = db.head;
            db.run(`DELETE FROM parent`);
            expect(() => db.revert(emptied)).toThrow(ConflictError);
            expect(count()).toBe(0);
            expect((raw.get('PRAGMA foreign_keys') as { foreign_keys: number | bigint }).foreign_keys == 1).toBe(true);
            // 부모를 지운 버전을 먼저 취소하면 된다.
            db.revert(db.head);
            db.revert(emptied);
            expect(count()).toBe(2);
            // 외래 키 검사를 끈 연결은 검사하지 않는다.
            const loose = open();
            loose.exec('PRAGMA foreign_keys = OFF');
            const other = openHistory(loose, { migrations: fk });
            closing.push(other);
            other.run(`INSERT INTO parent VALUES (1, 'p')`);
            const made = other.head;
            other.run(`INSERT INTO child VALUES (1, 1, 'c')`);
            other.revert(made);
            expect(other.all('SELECT id FROM parent')).toEqual([]);
            expect(other.all('SELECT id FROM child')).toHaveLength(1);
        });

        test('사용자 트리거를 다시 실행하지 않고, 그 트리거가 한 일도 함께 취소한다', () => {
            db = openHistory(open(), { migrations: [(m) => {
                m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT);
                    CREATE TABLE audit (id INTEGER PRIMARY KEY, what TEXT);
                    CREATE TRIGGER docs_audit AFTER UPDATE OF title ON docs BEGIN INSERT INTO audit (what) VALUES (old.title || '>' || new.title); END`);
                m.track('docs');
                m.track('audit');
            }] });
            const audit = () => db.all<{ what: string }>('SELECT what FROM audit ORDER BY id').map((r) => r.what);
            db.run(`INSERT INTO docs VALUES (1, 'a', 'x')`);
            db.run(`UPDATE docs SET title = 'b'`);
            const titled = db.head;
            db.run(`UPDATE docs SET body = 'y'`);
            db.revert(titled);
            expect(db.get('SELECT title, body FROM docs')).toEqual({ title: 'a', body: 'y' });
            expect(audit()).toEqual([]);
            db.run(`UPDATE docs SET title = 'c'`);
            expect(audit()).toEqual(['a>c']);
        });

        test('기본 키 값을 바꾼 버전은 그 테이블에 뒤의 변경이 없을 때만 취소한다', () => {
            start();
            db.run(`INSERT INTO notes VALUES ('a', 1), ('b', 2)`);
            db.run(`INSERT INTO docs (id, title) VALUES (1, 't')`);
            db.run(`UPDATE notes SET k = 'c' WHERE k = 'a'`);
            const rekey = db.head;
            db.run(`UPDATE docs SET title = 'u'`);
            const keys = () => db.all<{ k: string }>('SELECT k FROM notes ORDER BY k').map((r) => r.k);
            const made = db.revert(rekey);
            expect(keys()).toEqual(['a', 'b']);
            db.revert(made);
            expect(keys()).toEqual(['b', 'c']);
            const again = db.head;
            db.run(`UPDATE notes SET v = 20 WHERE k = 'b'`);
            expect(() => db.revert(again)).toThrow(ConflictError);
            expect(keys()).toEqual(['b', 'c']);
        });

        test('제약이 겹친 행을 지우게 되어 있는 테이블에서 다른 행을 지우는 취소는 거부한다', () => {
            db = openHistory(open(), { migrations: [(m) => {
                m.exec(`CREATE TABLE pages (id INTEGER PRIMARY KEY, slug TEXT UNIQUE ON CONFLICT REPLACE, body TEXT)`);
                m.track('pages');
            }] });
            const pages = () => db.all('SELECT id, slug FROM pages ORDER BY id');
            db.run(`INSERT INTO pages (id, slug) VALUES (1, 'intro'), (5, 'old')`);
            db.run(`UPDATE pages SET slug = 'overview' WHERE id = 1`);
            const rename = db.head;
            db.run(`DELETE FROM pages WHERE id = 5`);
            const removed = db.head;
            db.run(`INSERT INTO pages (id, slug) VALUES (2, 'intro'), (3, 'old')`);
            const head = db.head, before = pages();
            // 이름을 되돌리는 수정과 지운 행을 되살리는 추가가 모두 뒤에 넣은 행을 지우게 된다.
            for (const v of [rename, removed]) {
                expect(thrown(() => db.revert(v))).toMatchObject({ name: 'ConflictError', version: null, table: 'pages' });
                expect(pages()).toEqual(before);
                expect(db.head).toBe(head);
            }
            // 겹치는 행이 없으면 취소한다.
            db.run(`UPDATE pages SET slug = 'intro 2' WHERE id = 2`);
            db.revert(rename);
            expect(pages()).toEqual([{ id: 1, slug: 'intro' }, { id: 2, slug: 'intro 2' }, { id: 3, slug: 'old' }]);
        });

        test('압축이 합친 버전은 취소하지 않고, olderThan 보다 최근인 버전은 그대로 취소한다', () => {
            const { alice, bob } = pair('merged.db');
            const t = Date.now(), clock = vi.spyOn(Date, 'now');
            try {
                clock.mockReturnValue(t);
                alice.run(`INSERT INTO docs (id, title, body) VALUES (1, 'A', 'draft')`);
                alice.savePoint('처음');
                alice.run(`UPDATE docs SET title = 'published' WHERE id = 1`);
                bob.run(`UPDATE docs SET body = 'edited' WHERE id = 1`);
                const old = bob.lastWrite!;
                // 이름을 붙여도 그 버전이 앞의 버전을 흡수하는 것은 막지 않는다. 번호와 내용이 남는다.
                bob.savePoint('본문');
                clock.mockReturnValue(t + 700_000);
                alice.run(`UPDATE docs SET status = 'x' WHERE id = 1`);
                bob.run(`UPDATE docs SET status = 'y' WHERE id = 1`);
                const recent = bob.lastWrite!;
                // 10분보다 오래된 둘만 합쳐진다.
                expect(alice.compress('strong', { olderThan: 600_000 })).toBe(1);
                expect(bob.versions().filter((v) => v.merged).map((v) => v.id)).toEqual([old]);
                expect(bob.changes(old).map((c) => c.after)).toEqual([{ title: 'published', body: 'edited' }]);
                const refused = thrown(() => bob.revert(old));
                expect(refused).toBeInstanceOf(HistoryError);
                expect(refused).not.toBeInstanceOf(ConflictError);
                expect((refused as Error).message).toMatch(/합친/);
                expect(doc(alice)).toEqual({ title: 'published', body: 'edited', status: 'y' });
                bob.revert(recent);
                expect(doc(alice)).toEqual({ title: 'published', body: 'edited', status: 'x' });
            }
            finally { clock.mockRestore(); }
        });

        test('UNIQUE 제약에 걸리면 SQLite 의 오류가 나오고 아무것도 바뀌지 않는다', () => {
            db = openHistory(open(), { migrations: [(m) => {
                m.exec('CREATE TABLE pages (id INTEGER PRIMARY KEY, slug TEXT UNIQUE)');
                m.track('pages');
            }] });
            db.run(`INSERT INTO pages VALUES (1, 'a')`);
            db.run(`UPDATE pages SET slug = 'b' WHERE id = 1`);
            const renamed = db.head;
            db.run(`INSERT INTO pages VALUES (2, 'a')`);
            const head = db.head;
            const err = thrown(() => db.revert(renamed));
            expect(err).toBeInstanceOf(Error);
            expect(err).not.toBeInstanceOf(HistoryError);
            expect(String((err as Error).message)).toMatch(/UNIQUE/);
            expect(db.head).toBe(head);
            expect(db.all<{ slug: string }>('SELECT slug FROM pages ORDER BY id').map((r) => r.slug)).toEqual(['b', 'a']);
            db.run(`UPDATE pages SET slug = 'c' WHERE id = 2`);
            expect(db.head).toBe(head + 1);
        });

        test('연결을 직접 쓴 변경을 먼저 버전으로 묶는다', () => {
            const raw: Driver = open();
            db = openHistory(raw, { migrations });
            db.run(`INSERT INTO docs (id, title, body) VALUES (1, 't', 'a')`);
            db.run(`UPDATE docs SET body = 'b'`);
            const edit = db.head;
            raw.run(`UPDATE docs SET status = 'outside'`);
            db.revert(edit);
            expect(doc()).toEqual({ title: 't', body: 'a', status: 'outside' });
            expect(db.versions().map((v) => v.kind)).toEqual(['migration', 'normal', 'normal', 'external', 'normal']);
            // 밖의 쓰기가 같은 열을 바꿨으면 겹친다. 거부하면 밖의 쓰기를 버전으로 묶은 것도 함께 되돌아간다.
            db.run(`UPDATE docs SET body = 'c'`);
            const again = db.head;
            raw.run(`UPDATE docs SET body = 'outside'`);
            expect(thrown(() => db.revert(again))).toMatchObject({ name: 'ConflictError', version: again + 1 });
            expect(doc()?.body).toBe('outside');
            expect(db.versions()).toHaveLength(6);
        });
    });

    test.each(['UTF-16le', 'UTF-16be'])('%s DB 에서도 JSON 을 거치지 못하는 글 키의 행을 가려낸다', (encoding) => {
        const tmp = tempDir(), path = tmp.file('wide.db');
        dirs.push(tmp);
        const raw = open(path);
        raw.exec(`PRAGMA encoding = '${encoding}'`);
        const alice = openHistory(raw, { migrations }), bob = openHistory(open(path), { migrations });
        closing.push(alice, bob);
        // x 와 U+FFFF 를 DB 인코딩의 바이트로 적는다.
        const odd = `CAST(x'${encoding === 'UTF-16le' ? '7800FFFF' : '0078FFFF'}' AS TEXT)`;
        alice.run(`INSERT INTO notes VALUES (${odd}, 1), ('가', 2)`);
        const base = bob.head;
        alice.run(`UPDATE notes SET v = 10 WHERE k = ${odd}`);
        const edit = alice.head;
        expect(bob.run(`UPDATE notes SET v = 20 WHERE k = '가'`, [], { base }).changes).toBe(1);
        expect(thrown(() => bob.run(`UPDATE notes SET v = 30 WHERE k = ${odd}`, [], { base }))).toMatchObject({ name: 'ConflictError', version: edit, table: 'notes' });
        expect(bob.changes(edit).map((c) => [c.table, c.op, c.before, c.after])).toEqual([['notes', 'update', { v: 1 }, { v: 10 }]]);
        const values = (h: History) => h.all<{ v: number }>('SELECT v FROM notes ORDER BY v').map((r) => Number(r.v));
        // 보는 연결만 과거를 읽는다. 다른 연결은 그동안에도 지금 내용을 읽는다.
        expect(bob.view(base, () => [values(bob), values(alice)])).toEqual([[1, 2], [10, 20]]);
        bob.revert(edit);
        expect(values(alice)).toEqual([1, 20]);
        expect(alice.get<{ n: number }>(`SELECT count(*) AS n FROM notes WHERE k = ${odd}`)?.n == 1).toBe(true);
    });

    test('이름이 index \' 로 시작하는 테이블에서 합친 UNIQUE 값 교환을 이동한다', () => {
        db = openHistory(open(), { migrations: [(m) => {
            m.exec(`CREATE TABLE "index '2026'" (id INTEGER PRIMARY KEY, slug TEXT UNIQUE)`);
            m.track(`index '2026'`, { slug: 'weak' });
        }] });
        const slugs = () => db.all<{ slug: string }>(`SELECT slug FROM "index '2026'" ORDER BY id`).map((r) => r.slug);
        db.run(`INSERT INTO "index '2026'" VALUES (1, 'a'), (2, 'b')`);
        const start = db.head;
        db.savePoint('처음');
        db.run(`UPDATE "index '2026'" SET slug = 'tmp' WHERE id = 1`);
        db.run(`UPDATE "index '2026'" SET slug = 'a' WHERE id = 2`);
        db.run(`UPDATE "index '2026'" SET slug = 'b' WHERE id = 1`);
        expect(db.compress('weak')).toBe(2);
        db.goto(start);
        expect(slugs()).toEqual(['a', 'b']);
        expect(db.redo()).toBe(true);
        expect(slugs()).toEqual(['b', 'a']);
    });
});
