import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { betterSqlite3, ConflictError, HistoryError, openHistory, type Driver, type Migration } from './index';
import { isBun, openTestDriver } from './regression-test-helpers';

const dir = mkdtempSync(join(tmpdir(), 'shared-history-review-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let nextFile = 0;
const schema: Migration = m => {
    m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT, body TEXT); INSERT INTO docs VALUES(1,'A','draft')");
    m.track('docs');
};
const page = 'SELECT title, body FROM docs WHERE id=1';

describe.each(isBun ? ['bun:sqlite'] : ['node:sqlite', 'better-sqlite3'])('%s shared history', name => {
    const close: Driver[] = [];
    afterEach(() => { for (const driver of close.splice(0)) driver.close(); });
    async function pair(migration = schema, wrapReader = (d: Driver) => d) {
        const path = join(dir, String(++nextFile));
        async function open() {
            if (name !== 'better-sqlite3') return openTestDriver(path);
            const { default: Database } = await import('better-sqlite3');
            const driver = betterSqlite3(new Database(path));
            close.push(driver);
            return driver;
        }
        const first = await open();
        first.exec('PRAGMA journal_mode=WAL');
        const opts = { migrations: [migration] };
        return { alice: openHistory(first, opts), bob: openHistory(wrapReader(await open()), opts), openConnection: open };
    }

    test('reverting a rename preserves a page another author created at the old slug', async () => {
        const { alice, bob } = await pair(m => {
            m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, slug TEXT UNIQUE ON CONFLICT REPLACE); INSERT INTO docs VALUES(1,'intro')");
            m.track('docs');
        });
        alice.run("UPDATE docs SET slug='overview' WHERE id=1");
        const rename = alice.head;
        bob.run("INSERT INTO docs VALUES(2,'intro')");
        const live = bob.head;
        let error: unknown;
        try { alice.revert(rename); } catch (e) { error = e; }
        expect({ rejected: error instanceof ConflictError, head: bob.head, pages: bob.all('SELECT * FROM docs ORDER BY id') })
            .toEqual({ rejected: true, head: live, pages: [{ id: 1, slug: 'overview' }, { id: 2, slug: 'intro' }] });
    });

    test('a bookmark preserves its snapshot while personal undo refuses an absorbed edit', async () => {
        const { alice, bob } = await pair();
        alice.run("UPDATE docs SET title='published' WHERE id=1");
        bob.run("UPDATE docs SET body='edited' WHERE id=1");
        const own = bob.savePoint('my body edit');
        alice.compress('strong', { maxChanges: 2 });
        expect(bob.view(own.version, () => bob.get(page))).toEqual({ title: 'published', body: 'edited' });
        expect(() => bob.revert(own.version)).toThrow(HistoryError);
        expect(alice.get(page)).toEqual({ title: 'published', body: 'edited' });
    });

    test('the change inspector returns a complete row key across a concurrent compression', async () => {
        let betweenReads: (() => void) | undefined;
        const { alice, bob } = await pair(schema, driver => ({ ...driver, all(sql, params) {
            const rows = driver.all(sql, params);
            if (sql.includes('j.key AS col')) betweenReads?.();
            return rows;
        } }));
        alice.run("UPDATE docs SET body='first' WHERE id=1");
        alice.run("UPDATE docs SET body='second' WHERE id=1");
        const tip = alice.head;
        betweenReads = () => { expect(alice.compress('strong', { maxChanges: 2 })).toBe(1); };
        const before = bob.changes(tip);
        expect(before).toHaveLength(1);
        expect(before[0].key).toEqual({ id: 1 });
        expect(['draft', 'first']).toContain(before[0].before['body']);
        expect(before[0].after).toEqual({ body: 'second' });
    });

    test('personal undo uses the head captured inside the writing transaction', async () => {
        const { alice, bob } = await pair();
        const mine = alice.transaction(() => {
            alice.run("UPDATE docs SET body='my edit'");
            return alice.head;
        });
        bob.run("UPDATE docs SET title='their edit'");
        alice.revert(mine);
        expect(bob.get(page)).toEqual({ title: 'their edit', body: 'draft' });
    });

    test('comparing heads inside the transaction only queues undo for an actual edit', async () => {
        const { alice, bob } = await pair();
        bob.run("UPDATE docs SET title='published'");
        const autosave = (body: string) => alice.transaction(() => {
            const start = alice.head;
            alice.run('UPDATE docs SET body=? WHERE id=1', [body]);
            const end = alice.head;
            return end === start ? undefined : end;
        });
        expect(autosave('draft')).toBeUndefined();
        const own = autosave('revised');
        expect(own).toBeDefined();
        alice.revert(own!);
        expect(bob.get(page)).toEqual({ title: 'published', body: 'draft' });
    });

    test('a path to a real version is either populated or reported missing during compression', async () => {
        let afterLookup: (() => void) | undefined;
        const { alice, bob } = await pair(schema, driver => ({ ...driver, get(sql, params) {
            const result = driver.get(sql, params);
            if (sql.startsWith('SELECT parent FROM _h_versions')) afterLookup?.();
            return result;
        } }));
        const root = alice.head;
        alice.run("UPDATE docs SET body='first'");
        const target = alice.head;
        alice.run("UPDATE docs SET body='second'");
        afterLookup = () => { expect(alice.compress('strong')).toBe(1); };
        let ids: number[];
        try { ids = bob.versions({ pathTo: target }).map(v => v.id); }
        catch (error) {
            expect(error).toBeInstanceOf(HistoryError);
            return;
        }
        expect(ids).toEqual([root, target]);
    });

    test('rereading a rejected sheet edit after compression cannot identify which cell had conflicted', async () => {
        const observe = async (column: 'title' | 'body') => {
            const { alice, bob } = await pair();
            const base = bob.head;
            const original = bob.get<{ title: string; body: string }>(page)!;
            alice.run(`UPDATE docs SET ${column}=? WHERE id=1`, ['under review']);
            alice.run(`UPDATE docs SET ${column}=? WHERE id=1`, [original[column]]);
            let conflict: ConflictError | undefined;
            try { bob.run("UPDATE docs SET title='new title', body='new body' WHERE id=1", [], { base }); }
            catch (error) {
                if (!(error instanceof ConflictError)) throw error;
                conflict = error;
            }
            expect(conflict?.table).toBe('docs');
            expect(conflict?.version).toEqual(expect.any(Number));
            const reported = conflict!.version!;
            // The original history distinguishes the two runs before maintenance.
            expect(Object.keys(bob.changes(reported)[0].after)).toEqual([column]);
            expect(alice.compress('strong')).toBe(1);
            const ids = bob.versions().map(v => v.id);
            return {
                current: bob.get(page), base: bob.view(base, () => bob.get(page)),
                reported: { table: conflict!.table, version: reported },
                history: ids.map(id => ({ id, changes: bob.changes(id) })),
            };
        };
        expect(await observe('title')).toEqual(await observe('body'));
    });

    test.each([false, true])('saving selected rows after another editor deletes one (require every row: %s)', async requireEveryRow => {
        const { alice, bob } = await pair();
        alice.run("INSERT INTO docs VALUES(2,'B','draft')");
        const selection = bob.transaction(() => ({
            base: bob.head,
            ids: bob.all<{ id: number }>('SELECT id FROM docs ORDER BY id').map(row => row.id),
        }));
        alice.run('DELETE FROM docs WHERE id=1');
        const deletion = alice.head;
        const save = () => bob.transaction(() => {
            const { changes } = bob.run("UPDATE docs SET body='reviewed' WHERE id IN (?, ?)", selection.ids);
            if (requireEveryRow && changes !== selection.ids.length) throw new Error('selection changed');
            return changes;
        }, { base: selection.base });
        if (requireEveryRow) {
            expect(save).toThrow('selection changed');
            expect(bob.lastWrite).toBeNull();
            expect(alice.head).toBe(deletion);
        } else {
            expect(save()).toBe(1);
            expect(bob.changes(bob.lastWrite!).map(change => change.key)).toEqual([{ id: 2 }]);
        }
        expect(alice.all('SELECT id,body FROM docs')).toEqual([{ id: 2, body: requireEveryRow ? 'draft' : 'reviewed' }]);
    });

    test('a bookmark requested after autosave can protect another editor’s version instead', async () => {
        const { alice, bob } = await pair();
        const mine = alice.transaction(() => {
            const start = alice.head;
            alice.run("UPDATE docs SET body='my edit'");
            expect(alice.head).not.toBe(start);
            // Public savePoint() requires leaving the writing transaction.
            expect(() => alice.savePoint('my edit')).toThrow(HistoryError);
            return alice.head;
        });
        bob.run("UPDATE docs SET title='first review'");
        bob.run("UPDATE docs SET title='published'");
        const bookmark = alice.savePoint('my edit');
        expect(bookmark.version).toBe(bob.head);
        expect(bookmark.version).not.toBe(mine);
        expect(bob.compress('strong', { maxChanges: 2 })).toBe(1);
        expect(alice.savePoints()).toContainEqual(bookmark);
        expect(() => alice.revert(mine)).toThrow(HistoryError);
        expect(alice.view(bookmark.version, () => alice.get(page))).toEqual({ title: 'published', body: 'my edit' });
    });

    test('the registered search projection shows the preview and returns to the live title afterward', async () => {
        const { alice, bob } = await pair(m => {
            schema(m);
            m.exec(`CREATE TABLE search(id INTEGER PRIMARY KEY, title TEXT);
                INSERT INTO search SELECT id, title FROM docs;
                CREATE TRIGGER sync_title AFTER UPDATE ON docs BEGIN UPDATE search SET title=new.title WHERE id=new.id; END;
                CREATE TRIGGER add_title AFTER INSERT ON docs BEGIN INSERT INTO search VALUES(new.id, new.title); END;
                CREATE TRIGGER drop_title AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id=old.id; END;`);
            for (const name of ['sync_title', 'add_title', 'drop_title']) m.replayTrigger(name);
        });
        const base = alice.head;
        alice.run("UPDATE docs SET title='published'");
        const lookup = 'SELECT title FROM search WHERE id=1';
        const seen = alice.view(base, () => ({ inside: alice.get(lookup), outside: bob.get(lookup) }));
        expect(alice.get(lookup)).toEqual({ title: 'published' });
        alice.run("UPDATE docs SET title='next'");
        expect(bob.get(lookup)).toEqual({ title: 'next' });
        expect(seen).toEqual({ inside: { title: 'A' }, outside: { title: 'published' } });
    });

    test('reverting an empty compressed batch is rejected and preserves a later title edit', async () => {
        const { alice, bob } = await pair();
        alice.run("UPDATE docs SET body='temporary'");
        alice.run("UPDATE docs SET body='draft'");
        const batch = alice.head;
        expect(alice.compress('strong')).toBe(1);
        expect(alice.changes(batch)).toEqual([]);
        bob.run("UPDATE docs SET title='published'");
        const bobsEdit = bob.lastWrite;
        expect(() => alice.revert(batch)).toThrow(HistoryError);
        expect(bob.head).toBe(bobsEdit);
        expect(bob.get(page)).toEqual({ title: 'published', body: 'draft' });
    });

    test.each([1_000, 610_000])('the undo window starts when a sheet import becomes visible (import duration %i ms)', async duration => {
        const { alice, bob } = await pair();
        const t = Date.now(), clock = vi.spyOn(Date, 'now');
        try {
            clock.mockReturnValue(t);
            bob.run("UPDATE docs SET title='earlier edit'");
            clock.mockReturnValue(t + 700_000);
            alice.transaction(() => {
                clock.mockReturnValue(t + 700_000 + duration);
                alice.run("UPDATE docs SET body='imported'");
            });
            const imported = alice.lastWrite!;
            clock.mockReturnValue(t + 700_000 + duration + 1);
            expect(bob.get(page)).toEqual({ title: 'earlier edit', body: 'imported' });
            bob.compress('strong', { olderThan: 600_000 });
            alice.revert(imported);
            expect(bob.get(page)).toEqual({ title: 'earlier edit', body: 'draft' });
        } finally {
            clock.mockRestore();
        }
    });

    test('a failed outer save with an invalid base clears lastWrite just like a SQL error', async () => {
        const { alice } = await pair();
        alice.run("UPDATE docs SET title='first'");
        expect(alice.lastWrite).toBe(alice.head);
        expect(() => alice.run("UPDATE docs SET body='second'", [], { base: -1 })).toThrow(HistoryError);
        expect(alice.lastWrite).toBeNull();
    });

    test.each([1_000, 61_000])('the returned undo version remains redoable immediately after replay (%i ms)', async duration => {
        let replayed: (() => void) | undefined;
        const { alice, bob } = await pair(schema, driver => ({ ...driver, run(sql, params) {
            const result = driver.run(sql, params);
            if (sql.startsWith('UPDATE main."docs" SET')) replayed?.();
            return result;
        } }));
        const start = Date.now(), clock = vi.spyOn(Date, 'now');
        try {
            clock.mockReturnValue(start);
            bob.run("UPDATE docs SET body='my edit'");
            const mine = bob.lastWrite!;
            alice.run("UPDATE docs SET title='published'");
            const undoStarted = start + 120_000;
            clock.mockReturnValue(undoStarted);
            replayed = () => clock.mockReturnValue(undoStarted + duration);
            const undo = bob.revert(mine);
            expect(Date.now()).toBe(undoStarted + duration);
            replayed = undefined;
            expect(alice.get(page)).toEqual({ title: 'published', body: 'draft' });
            clock.mockReturnValue(undoStarted + duration + 1);
            alice.compress('strong', { olderThan: 60_000 });
            bob.revert(undo);
            expect(alice.get(page)).toEqual({ title: 'published', body: 'my edit' });
        } finally {
            clock.mockRestore();
        }
    });

    test('bounded compression preserves every surviving sheet snapshot on both branches', async () => {
        const { alice, bob } = await pair();
        const fork = alice.head;
        const copies = new Map([[fork, alice.get(page)]]);
        for (const branch of ['A', 'B']) {
            alice.goto(fork);
            for (let i = 1; i <= 5; i++) {
                alice.run(i % 2 ? 'UPDATE docs SET body=?' : 'UPDATE docs SET title=?', [branch + i]);
                copies.set(alice.head, alice.get(page));
                if (i === 3) alice.savePoint(branch);
            }
        }
        let passes = 0;
        for (;;) {
            const removed = alice.compress('strong', { maxChanges: 2 });
            for (const v of bob.versions()) {
                expect(bob.view(v.id, () => bob.get(page))).toEqual(copies.get(v.id));
            }
            if (!removed) break;
            expect(++passes).toBeLessThan(copies.size);
        }
        expect(passes).toBeGreaterThan(1);
    });

    test('the change list counts individual row operations before compression', async () => {
        const { alice, bob } = await pair();
        alice.transaction(() => {
            alice.run("UPDATE docs SET title='published'");
            alice.run("UPDATE docs SET body='revised'");
        });
        const updates = bob.changes(alice.lastWrite!);
        expect(updates.map(c => [c.key, c.before, c.after])).toEqual([
            [{ id: 1 }, { title: 'A' }, { title: 'published' }],
            [{ id: 1 }, { body: 'draft' }, { body: 'revised' }],
        ]);
        alice.run("UPDATE docs SET body='final'");
        const tip = alice.lastWrite!;
        expect(alice.compress('strong')).toBe(1);
        expect(bob.changes(tip)).toEqual([{
            table: 'docs', op: 'update', key: { id: 1 },
            before: { title: 'A', body: 'draft' }, after: { title: 'published', body: 'final' },
        }]);
    });

    test('version links returned by a read-only preview survive pending external imports', async () => {
        const { alice, bob, openConnection } = await pair();
        const importer = await openConnection();
        const base = bob.head;
        importer.run("UPDATE docs SET body='imported draft' WHERE id=1");
        const published = alice.versions().map(v => v.id);
        const link = bob.view(base, () => {
            const ids = bob.versions().map(v => v.id);
            const last = ids.at(-1)!;
            return { ids, last, changes: bob.changes(last) };
        });
        expect(alice.versions().map(v => v.id)).toEqual(published);
        importer.run("UPDATE docs SET title='imported title' WHERE id=1");
        alice.savePoint('imports complete');
        expect({ previewIds: link.ids, changesAfterPublication: alice.changes(link.last) })
            .toEqual({ previewIds: published, changesAfterPublication: link.changes });
    });

    test('two ordinary edits can still be compressed after a skipped import at the batch boundary', async () => {
        const { alice, bob } = await pair(m => {
            schema(m);
            m.exec('CREATE TABLE imports(code TEXT PRIMARY KEY)');
            m.track('imports');
        });
        alice.run("INSERT INTO imports VALUES(CAST(x'80' AS TEXT))");
        const imported = alice.head;
        alice.run("UPDATE docs SET body='revised'");
        alice.run("UPDATE docs SET body='final'");
        const first = bob.compress('strong', { maxChanges: 2 });
        const second = bob.compress('strong', { maxChanges: 2 });
        const unrestricted = bob.compress('strong');
        expect(alice.view(imported, () => alice.get('SELECT hex(code) AS bytes FROM imports'))).toEqual({ bytes: '80' });
        expect({ first, second, unrestricted }).toEqual({ first: 1, second: 0, unrestricted: 0 });
    });

    test('paged history, conflict checks and a throwing preview preserve live edits across bounded compression', async () => {
        const { alice, bob } = await pair();
        const base = bob.head, liveData = () => bob.get('PRAGMA data_version');
        alice.run("UPDATE docs SET body='one'");
        alice.run("UPDATE docs SET body='two'");
        const tip = alice.head;
        expect(bob.compress('strong', { maxChanges: 2 })).toBe(1);
        expect(bob.versions({ pathTo: tip, before: tip, last: 1 }).map(v => v.id)).toEqual([base]);
        expect(() => bob.run("UPDATE docs SET body='stale'", [], { base })).toThrow(ConflictError);
        const current = bob.transaction(() => {
            bob.run("UPDATE docs SET title='separate'");
            return bob.head;
        }, { base });
        const before = liveData();
        expect(() => alice.revert(tip)).toThrow(HistoryError);
        const reverted = alice.revert(current);
        expect(bob.get(page)).toEqual({ title: 'A', body: 'two' });
        const after = liveData();
        expect(after).not.toEqual(before);
        const rowid = () => alice.get('SELECT last_insert_rowid() AS n');
        const priorRowid = rowid();
        expect(() => alice.view(current, () => {
            expect(alice.get(page)).toEqual({ title: 'separate', body: 'two' });
            expect(bob.get(page)).toEqual({ title: 'A', body: 'two' });
            alice.get("INSERT INTO docs VALUES(27,'preview','discard') RETURNING id");
            throw new Error('stop preview');
        })).toThrow('stop preview');
        expect(rowid()).toEqual(priorRowid);
        expect(liveData()).toEqual(after);
        expect(alice.get('SELECT id FROM docs WHERE id=27')).toBeUndefined();
        expect(alice.head).toBe(reverted);
        expect(alice.versions({ last: 1 })[0].id).toBe(reverted);
    });
});
