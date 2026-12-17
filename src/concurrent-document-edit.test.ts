import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { betterSqlite3, HistoryError, openHistory, type OpenOptions } from './index';
import { isBun, openTestDriver } from './regression-test-helpers';

const dir = mkdtempSync(join(tmpdir(), 'document-edit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function editors(file: string) {
    const path = join(dir, file);
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT COLLATE NOCASE); INSERT INTO docs VALUES (1, 'middle')");
        m.track('docs');
    }] };
    return {
        alice: openHistory(await openTestDriver(path), options),
        bob: openHistory(await openTestDriver(path), options),
    };
}

const read = 'SELECT body FROM docs WHERE id = 1';
const save = 'UPDATE docs SET body = ? WHERE id = 1';

test('a WAL editor sees the previous history until compression commits, then can retry its save', async () => {
    const path = join(dir, 'compress-visibility.db');
    const first = await openTestDriver(path), second = await openTestDriver(path);
    first.exec('PRAGMA journal_mode=WAL');
    second.exec('PRAGMA busy_timeout=0');
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'initial')");
        m.track('docs');
    }] };
    let beforeCommit: (() => void) | undefined;
    const maintenance = openHistory({ ...first, exec(sql) {
        if (sql === 'COMMIT') beforeCommit?.();
        first.exec(sql);
    } }, options);
    const editor = openHistory(second, options);
    maintenance.run(save, ['draft']);
    const remembered = editor.head;
    maintenance.run(save, ['published']);
    const tip = editor.head;
    let observed = false;
    beforeCommit = () => {
        expect(editor.versions().some(v => v.id === remembered)).toBe(true);
        expect(editor.get(read)).toEqual({ body: 'published' });
        expect(() => editor.run(save, ['next'])).toThrow(/locked|busy/i);
        observed = true;
    };
    expect(maintenance.compress('strong')).toBe(1);
    expect(observed).toBe(true);
    expect(editor.head).toBe(tip);
    expect(() => editor.goto(remembered)).toThrow(HistoryError);
    expect(editor.run(save, ['next']).changes).toBe(1);
    expect(maintenance.get(read)).toEqual({ body: 'next' });
});

test('a version survives shared bookmark deletion until its last bookmark is removed and history is compressed', async () => {
    const { alice, bob } = await editors('shared-bookmarks.db');
    alice.run(save, ['review copy']);
    const a = alice.savePoint('review'), b = bob.savePoint('review');
    expect(a.version).toBe(b.version);
    expect(a.id).not.toBe(b.id);
    bob.run(save, ['published']);
    bob.removeSavePoint(a.id);
    expect(alice.savePoints()).toEqual([b]);
    expect(alice.compress('strong')).toBe(0);
    expect(alice.versions().some(v => v.id === a.version)).toBe(true);
    alice.removeSavePoint(b.id);
    expect(bob.savePoints()).toEqual([]);
    expect(bob.compress('strong')).toBe(1);
    expect(() => alice.goto(a.version)).toThrow(HistoryError);
});

test('recovering an unlabeled edit from sibling branches makes each candidate visible to the other editor', async () => {
    const { alice, bob } = await editors('find-branch.db');
    const fork = alice.head;
    for (const body of ['first proposal', 'the missing paragraph', 'published']) {
        alice.goto(fork);
        alice.run(save, [body]);
    }
    const live = alice.head;
    expect(bob.redo()).toBe(false);
    const candidates = bob.versions().filter(v => v.parent === fork && v.id !== live);
    expect(candidates.map(v => v.label)).toEqual([null, null]);
    const seenByAlice: string[] = [];
    for (const candidate of candidates) {
        bob.goto(candidate.id);
        seenByAlice.push(alice.get<{ body: string }>(read)!.body);
        if (bob.get<{ body: string }>(read)!.body === 'the missing paragraph') break;
    }
    expect(seenByAlice).toEqual(['first proposal', 'the missing paragraph']);
    bob.goto(live);
    expect(alice.get(read)).toEqual({ body: 'published' });
});

test('undo and redo in a shared page act on the last edit even across independent paragraphs', async () => {
    const { author: alice, reader: bob } = await commentEditors('paragraph-undo.db',
        "CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'intro'), (2, 'end')");
    const page = () => bob.all<{ body: string }>('SELECT body FROM docs ORDER BY id').map(p => p.body);
    alice.run(save, ['new intro']);
    bob.run("UPDATE docs SET body = 'new end' WHERE id = 2");
    expect(alice.undo()).toBe(true);
    expect(page()).toEqual(['new intro', 'end']);
    expect(alice.redo()).toBe(true);
    expect(page()).toEqual(['new intro', 'new end']);
});

test('returning from history can take a confirmed save off the live branch', async () => {
    const { alice: viewer, bob: editor } = await editors('history-preview.db');
    const past = viewer.head;
    editor.run(save, ['published']);
    const live = editor.head;
    viewer.goto(past);
    const draft = editor.transaction(() => ({ head: editor.head, body: editor.get<{ body: string }>(read)!.body }));
    expect(draft).toEqual({ head: past, body: 'middle' });
    const saved = editor.transaction(() => {
        if (editor.head !== draft.head) throw new Error('stale draft');
        expect(editor.run(save, [draft.body + ' + comment']).changes).toBe(1);
        return editor.head;
    });
    viewer.goto(live);
    expect(editor.get(read)).toEqual({ body: 'published' });
    expect(editor.redo()).toBe(false);
    expect(editor.versions().find(v => v.id === saved)?.parent).toBe(past);
    editor.goto(saved);
    expect(editor.get(read)).toEqual({ body: 'middle + comment' });
});

test('a cell predicate accepts independent cell edits and rejects a stale edit to the same cell', async () => {
    const { author: alice, reader: bob } = await commentEditors('independent-cells.db',
        "CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT, status TEXT); INSERT INTO docs VALUES (1, 'draft', 'open')");
    const initial = bob.transaction(() => ({
        head: bob.head,
        ...bob.get<{ title: string; status: string }>('SELECT title, status FROM docs WHERE id = 1')!,
    }));
    alice.run("UPDATE docs SET title = 'published' WHERE id = 1");
    bob.transaction(() => {
        expect(bob.head).not.toBe(initial.head);
        expect(bob.run("UPDATE docs SET title = 'review' WHERE id = 1 AND title IS ? COLLATE BINARY", [initial.title]).changes).toBe(0);
        expect(bob.run("UPDATE docs SET status = 'closed' WHERE id = 1 AND status IS ? COLLATE BINARY", [initial.status]).changes).toBe(1);
    });
    expect(alice.get('SELECT title, status FROM docs')).toEqual({ title: 'published', status: 'closed' });
});

test.each([false, true])('opening a current file changes no rows on the reader (query_only=%s)', async queryOnly => {
    const path = join(dir, `query-only-${queryOnly}.db`);
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'published')");
        m.track('docs');
    }] };
    const writer = openHistory(await openTestDriver(path), options);
    const connection = await openTestDriver(path);
    if (queryOnly) connection.exec('PRAGMA query_only = ON');
    const changes = 'SELECT total_changes() AS n';
    const before = connection.get(changes);
    expect(connection.get(read)).toEqual({ body: 'published' });
    const reader = openHistory(connection, options);
    expect(reader.head).toBe(writer.head);
    expect(reader.get(read)).toEqual({ body: 'published' });
    expect(reader.get(changes)).toEqual(before);
});

test.each([false, true])('a new WAL reader can open a migrated document (writer active=%s)', async active => {
    const path = join(dir, `joining-reader-${active}.db`);
    const first = await openTestDriver(path);
    first.exec('PRAGMA journal_mode = WAL');
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'published')");
        m.track('docs');
    }] };
    const writer = openHistory(first, options);
    const second = await openTestDriver(path);
    second.exec('PRAGMA busy_timeout = 0');
    const openReader = () => {
        expect(second.get(read)).toEqual({ body: 'published' });
        return openHistory(second, options);
    };
    const reader = active ? writer.transaction(() => {
        writer.run(save, ['updated']);
        const reader = openReader();
        expect(reader.get(read)).toEqual({ body: 'published' });
        return reader;
    }) : openReader();
    expect(reader.get(read)).toEqual({ body: active ? 'updated' : 'published' });
});

for (const column of ['slug', 'body']) {
    test.skipIf(isBun)(`node:sqlite restores a better-sqlite3 save point with U+FFFF in the ${column}`, async () => {
        const { default: Database } = await import('better-sqlite3');
        const path = join(dir, `mixed-utf16-${column}.db`);
        const writer = betterSqlite3(new Database(path));
        try {
            writer.exec("PRAGMA encoding = 'UTF-16le'");
            const opts: OpenOptions = { migrations: [m => {
                m.exec(`CREATE TABLE docs(slug TEXT PRIMARY KEY, body TEXT);
                    INSERT INTO docs VALUES ('draft', 'first');
                    UPDATE docs SET ${column} = CAST(x'4100FFFF' AS TEXT)`);
                m.track('docs');
            }] };
            const author = openHistory(writer, opts);
            const reader = openHistory(await openTestDriver(path), opts);
            const bytes = () => reader.get(`SELECT hex(${column}) AS bytes FROM docs`);
            const original = reader.savePoint('import');
            expect(bytes()).toEqual({ bytes: '4100FFFF' });
            author.run("UPDATE docs SET body = 'edited'");
            reader.goto(original.version);
            expect(bytes()).toEqual({ bytes: '4100FFFF' });
        } finally {
            writer.close();
        }
    });
}

test.each(['named', 'positional'])('one save consumes one queued draft with a %s parameter', async kind => {
    const { alice, bob } = await editors(`queued-draft-${kind}.db`);
    const drafts = ['first', 'second'];
    const next = () => drafts.shift();
    if (kind === 'named') {
        const binding = { get [isBun ? '$body' : 'body']() { return next(); } };
        alice.run('UPDATE docs SET body = $body WHERE id = 1', [binding]);
    } else {
        alice.run(save, Object.defineProperty([null], 0, { get: next }));
    }
    expect({ saved: bob.get(read), pending: drafts }).toEqual({ saved: { body: 'first' }, pending: ['second'] });
});

test('an editor can undo the preceding save after a version label getter throws', async () => {
    const { alice, bob } = await editors('label-error.db');
    alice.run(save, ['published']);
    const options = { get label(): string { throw new Error('label unavailable'); } };
    expect(() => alice.run(save, ['revision'], options)).toThrow('label unavailable');
    expect(bob.get(read)).toEqual({ body: 'published' });
    expect(alice.undo()).toBe(true);
    expect(bob.get(read)).toEqual({ body: 'middle' });
});

test('reading a document snapshot does not notify a second editor of a file change', async () => {
    const { alice, bob } = await editors('read-notification.db');
    const fileVersion = () => bob.get<{ data_version: number }>('PRAGMA data_version')!.data_version;
    const before = fileVersion();
    const body = alice.get(read);
    expect(fileVersion()).toBe(before);
    const snapshot = alice.transaction(() => ({ head: alice.head, body: alice.get(read) }));
    expect(snapshot).toEqual({ head: bob.head, body });
    expect(fileVersion()).toBe(before);
});

test('editors agree on version IDs when one requests qualified result column names', async () => {
    const { alice, bob } = await editors('qualified-results.db');
    alice.run(save, ['published']);
    expect(bob.get('SELECT body FROM docs')).toEqual({ body: 'published' });
    bob.run('PRAGMA short_column_names = OFF');
    bob.run('PRAGMA full_column_names = ON');
    expect(bob.get('SELECT body FROM docs')).toEqual({ 'docs.body': 'published' });
    const expected = { head: alice.head, ids: alice.versions().map(v => v.id) };
    expect({ head: bob.head, ids: bob.versions().map(v => v.id) }).toEqual(expected);
});

test('a read-only history snapshot lists the versions another editor can visit', async () => {
    const { alice, bob } = await editors('history-snapshot.db');
    const snapshot = alice.transaction(() => alice.versions().map(v => v.id));
    expect(snapshot).toEqual(bob.versions().map(v => v.id));
});

test('editors see the full save point name and version label', async () => {
    const { alice, bob } = await editors('history-names.db');
    const name = 'draft\0review';
    alice.run(save, ['edited'], { label: name });
    const point = alice.savePoint(name);
    const version = bob.versions().find(v => v.id === point.version);
    expect({ points: bob.savePoints(), label: version?.label }).toEqual({ points: [point], label: name });
});

test('a save point made from a truncated title matches the copy another editor reads', async () => {
    const { alice, bob } = await editors('truncated-title.db');
    const title = 'v1📌'.slice(0, 3);
    const point = alice.savePoint(title);
    const listed = bob.savePoints().find(s => s.id === point.id);
    expect(JSON.stringify(listed?.name)).toBe(JSON.stringify(point.name));
});

test('unconditional saves keep both versions and show the last body', async () => {
    const { alice, bob } = await editors('unconditional.db');
    const a = alice.get<{ body: string }>(read)!.body;
    const b = bob.get<{ body: string }>(read)!.body;
    expect(alice.run(save, ['left ' + a]).changes).toBe(1);
    expect(bob.run(save, [b + ' right']).changes).toBe(1);
    expect(alice.get(read)).toEqual({ body: 'middle right' });
    expect(alice.undo()).toBe(true);
    expect(bob.get(read)).toEqual({ body: 'left middle' });
});

test('head and body sampled together reject a draft from an undone version', async () => {
    const { alice, bob } = await editors('undo.db');
    alice.run(save, ['withdrawn']);
    const draft = bob.transaction(() => ({ base: bob.head, body: bob.get<{ body: string }>(read)!.body }));
    expect(alice.undo()).toBe(true);
    expect(bob.get(read)).toEqual({ body: 'middle' });

    bob.transaction(() => {
        if (bob.head === draft.base) bob.run(save, [draft.body + '!']);
    });
    expect(alice.get(read)).toEqual({ body: 'middle' });
});

test('body comparison rejects a stale save after a case-only edit', async () => {
    const { alice, bob } = await editors('case.db');
    const base = bob.get<{ body: string }>(read)!.body;
    alice.run(save, ['MIDDLE']);
    const result = bob.run(save + ' AND body COLLATE BINARY IS ?', [base + '!', base]);
    expect(result.changes).toBe(0);
});

test('a snapshot returned from a writing transaction identifies the body it read', async () => {
    const { alice, bob } = await editors('write-and-read.db');
    const draft = bob.transaction(() => {
        bob.run(save, ['withdrawn']);
        return bob.transaction(() => ({ base: bob.head, body: bob.get<{ body: string }>(read)!.body }));
    });
    expect(alice.undo()).toBe(true);
    bob.transaction(() => {
        if (bob.head === draft.base) bob.run(save, [draft.body + '!']);
    });
    expect(alice.get(read)).toEqual({ body: 'middle' });
});

test('the exact body predicate rejects a save after an embedded NUL suffix was removed', async () => {
    const { alice, bob } = await editors('nul.db');
    alice.run(save, ['middle\0end']);
    expect(alice.get('SELECT hex(body) AS bytes FROM docs')).toEqual({ bytes: '6D6964646C6500656E64' });
    const seen = bob.get<{ bytes: Uint8Array }>('SELECT CAST(body AS BLOB) AS bytes FROM docs WHERE id = 1')!.bytes;
    alice.run(save, ['middle']);
    const result = bob.run(save + ' AND CAST(body AS BLOB) IS ?', ['edited', seen]);
    expect(result.changes).toBe(0);
});

test('a snapshot taken after the final write can be used by the next editor', async () => {
    const { alice, bob } = await editors('batch.db');
    const draft = alice.transaction(() => {
        alice.run(save, ['first']);
        alice.run(save, ['final']);
        return { base: alice.head, body: alice.get<{ body: string }>(read)!.body };
    });
    bob.transaction(() => {
        if (bob.head === draft.base) bob.run(save, [draft.body + '!']);
    });
    expect(alice.get(read)).toEqual({ body: 'final!' });
});

test('a failed transaction keeps a fallback edit invisible to another connection', async () => {
    const { alice, bob } = await editors('rollback.db');
    const before = alice.head;
    expect(() => alice.transaction(() => {
        try { alice.run("INSERT OR ROLLBACK INTO docs VALUES (1, 'duplicate')"); }
        catch { alice.run(save, ['fallback']); }
        throw new Error('cancel batch');
    })).toThrow();
    expect(bob.head).toBe(before);
    expect(bob.get(read)).toEqual({ body: 'middle' });
});

async function commentEditors(file: string, schema: string, tracked = 'docs', replay: string[] = []) {
    const path = join(dir, file);
    const options: OpenOptions = { migrations: [m => {
        m.exec(schema);
        m.track(tracked);
        for (const trigger of replay) m.replayTrigger(trigger);
    }] };
    const open = async () => {
        const driver = await openTestDriver(path);
        driver.exec('PRAGMA foreign_keys = ON');
        return openHistory(driver, options);
    };
    return { author: await open(), reader: await open() };
}

test.each([false, true])('a saved slug swap in a table named "index \'2026\'" can be undone (compressed=%s)', async compressed => {
    const { author, reader } = await commentEditors(`catalog-swap-${compressed}.db`,
        `CREATE TABLE "index '2026'"(id INTEGER PRIMARY KEY, slug TEXT UNIQUE);
         INSERT INTO "index '2026'" VALUES (1, 'a'), (2, 'b')`, "index '2026'");
    const rows = () => reader.all(`SELECT slug FROM "index '2026'" ORDER BY id`);
    const before = rows(), base = reader.head;
    for (const [id, slug] of [[1, 'spare'], [2, 'a'], [1, 'b']]) {
        author.run(`UPDATE "index '2026'" SET slug = ? WHERE id = ?`, [slug, id]);
    }
    expect(rows()).toEqual([{ slug: 'b' }, { slug: 'a' }]);
    if (compressed) expect(author.compress('strong')).toBe(2);
    reader.goto(base);
    expect(rows()).toEqual(before);
});

test.each([false, true])('a saved measurement retains the sign of zero (compressed=%s)', async compressed => {
    const { author, reader } = await commentEditors(`signed-zero-${compressed}.db`,
        'CREATE TABLE docs(id INTEGER PRIMARY KEY, reading ANY) STRICT; INSERT INTO docs VALUES (1, 0.0)');
    const negativeZero = () => Object.is(reader.get<{ reading: number }>('SELECT reading FROM docs')!.reading, -0);
    const before = reader.savePoint('baseline');
    expect(negativeZero()).toBe(false);
    author.run('UPDATE docs SET reading = 1.5');
    author.run('UPDATE docs SET reading = -0.0');
    expect(negativeZero()).toBe(true);
    if (compressed) expect(author.compress('strong')).toBe(1);
    reader.goto(before.version);
    expect(negativeZero()).toBe(false);
});

test.each(['draft', '\uFEFFdraft'])('a named parameter finds the document created with a positional key (%j)', async slug => {
    const { author, reader } = await commentEditors(`named-slug-${slug.length}.db`,
        'CREATE TABLE docs(slug TEXT PRIMARY KEY, body TEXT)');
    author.run("INSERT INTO docs VALUES (?, 'first')", [slug]);
    expect(reader.get('SELECT body FROM docs WHERE slug = ?', [slug])).toEqual({ body: 'first' });
    const params = [isBun ? { $slug: slug } : { slug }];
    expect(reader.run("UPDATE docs SET body = 'second' WHERE slug = $slug", params).changes).toBe(1);
    expect(author.get('SELECT body FROM docs')).toEqual({ body: 'second' });
});

test.each([1999, 2000])('a second connection can undo a compressed edit to a %i-column sheet', async width => {
    const cells = Array.from({ length: width - 1 }, (_, i) => `cell_${i}`).join(', ');
    const { author, reader } = await commentEditors(`sheet-${width}.db`, `
        CREATE TABLE docs(id INTEGER PRIMARY KEY ON CONFLICT ABORT, ${cells});
        INSERT INTO docs(id, cell_0) VALUES (1, 0);
    `);
    const read = () => author.get('SELECT cell_0 FROM docs WHERE id = 1');
    author.run('UPDATE docs SET cell_0 = 1 WHERE id = 1');
    author.run('UPDATE docs SET cell_0 = 2 WHERE id = 1');
    expect(reader.undo()).toBe(true);
    expect(read()).toEqual({ cell_0: 1 });
    expect(reader.redo()).toBe(true);
    expect(author.compress('strong')).toBe(1);
    expect(reader.undo()).toBe(true);
    expect(read()).toEqual({ cell_0: 0 });
    expect(reader.redo()).toBe(true);
    expect(read()).toEqual({ cell_0: 2 });
}, 30_000);

test.each([false, true])('a second connection can undo a full sheet row edit (renumbered=%s)', async renumbered => {
    const cells = Array.from({ length: 1999 }, (_, i) => `c${i}`);
    const { author, reader } = await commentEditors(`whole-row-${renumbered}.db`, `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, ${cells.join(', ')});
        INSERT INTO docs(id) VALUES (1);
    `);
    const edits = cells.map(c => `${c} = 7`);
    if (renumbered) edits.push('id = 2');
    expect(author.run(`UPDATE docs SET ${edits.join(', ')}`).changes).toBe(1);
    expect(reader.get('SELECT id, c1998 FROM docs')).toEqual({ id: renumbered ? 2 : 1, c1998: 7 });
    expect(reader.undo()).toBe(true);
    expect(author.get('SELECT id, c1998 FROM docs')).toEqual({ id: 1, c1998: null });
});

test('a saved version survives a compressed swap in a column named "Family, given"', async () => {
    const { author, reader } = await commentEditors('display-names.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, "Family, given" TEXT UNIQUE);
        INSERT INTO docs VALUES (1, 'Lee, Min'), (2, 'Kim, Jin');
    `);
    const original = reader.savePoint('Original');
    const names = () => reader.all('SELECT "Family, given" AS name FROM docs ORDER BY id');
    const before = names();
    const rename = 'UPDATE docs SET "Family, given" = ? WHERE id = ?';
    author.run(rename, ['pending', 1]);
    reader.run(rename, ['Lee, Min', 2]);
    author.run(rename, ['Kim, Jin', 1]);
    const swapped = author.head;
    reader.goto(original.version);
    expect(names()).toEqual(before);
    author.goto(swapped);
    expect(author.compress('strong')).toBe(2);
    reader.goto(original.version);
    expect(names()).toEqual(before);
});

test.each(['editor title', "editor's title", 'editor\ntitle'])(
    'compression preserves a title swap under expression index %j', async index => {
        const { author, reader } = await commentEditors(encodeURIComponent(index) + '.db', `
            CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
            CREATE UNIQUE INDEX "${index}" ON docs(lower(title));
            INSERT INTO docs VALUES (1, 'A'), (2, 'B');
        `);
        const base = reader.head;
        const rename = 'UPDATE docs SET title = ? WHERE id = ?';
        author.run(rename, ['tmp', 1]);
        reader.run(rename, ['A', 2]);
        author.run(rename, ['B', 1]);
        const tip = author.head;
        reader.goto(base);
        author.goto(tip);
        expect(author.compress('strong')).toBe(2);
        reader.goto(base);
        expect(reader.all('SELECT title FROM docs ORDER BY id')).toEqual([{ title: 'A' }, { title: 'B' }]);
    },
);

test('a stale RETURNING save does not record a successful edit in the next statement', async () => {
    const { author, reader } = await commentEditors('stale-save-audit.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT);
        INSERT INTO docs VALUES (1, 'draft');
        CREATE TABLE saved_edits(doc INTEGER);
    `);
    const draft = reader.get<{ body: string }>(read)!.body;
    author.run(save, ['published']);
    reader.transaction(() => {
        const updated = reader.all(save + ' AND body IS ? RETURNING id', ['revision', draft]);
        expect(updated).toEqual([]);
        expect(reader.get('SELECT changes() AS n')).toEqual({ n: 0 });
        reader.run('INSERT INTO saved_edits SELECT 1 WHERE changes() = 1');
    });
    expect(author.get(read)).toEqual({ body: 'published' });
    expect(author.all('SELECT doc FROM saved_edits')).toEqual([]);
});

test('the storage type distinguishes a text body from a BLOB of identical bytes', async () => {
    const { alice, bob } = await editors('body-storage.db');
    alice.run(save, ['draft\0v1']);
    const seen = bob.get<{ bytes: Uint8Array; kind: string }>(
        'SELECT CAST(body AS BLOB) AS bytes, typeof(body) AS kind FROM docs WHERE id = 1',
    )!;
    expect(seen.kind).toBe('text');
    alice.run('UPDATE docs SET body = CAST(body AS BLOB) WHERE id = 1');
    const conditional = save + ' AND CAST(body AS BLOB) IS ?';
    expect(bob.run(conditional + ' AND typeof(body) = ?', ['edited', seen.bytes, seen.kind]).changes).toBe(0);
    expect(bob.run(conditional, ['edited', seen.bytes]).changes).toBe(1);
});

test('a conditional cell save detects an integer changed to an equal REAL', async () => {
    const { author, reader } = await commentEditors('cell-type.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, cell ANY) STRICT;
        INSERT INTO docs VALUES (1, 1);
    `);
    const seen = reader.get<{ cell: number; kind: string }>('SELECT cell, typeof(cell) AS kind FROM docs')!;
    expect(seen).toEqual({ cell: 1, kind: 'integer' });
    const before = author.head;
    author.run('UPDATE docs SET cell = 1.0 WHERE id = 1');
    expect(author.head).not.toBe(before);
    expect(reader.get('SELECT typeof(cell) AS kind FROM docs')).toEqual({ kind: 'real' });
    const result = reader.run('UPDATE docs SET cell = 2 WHERE id = 1 AND cell COLLATE BINARY IS ? AND typeof(cell) = ?', [seen.cell, seen.kind]);
    expect(result.changes).toBe(0);
});

test('undo respects a restrictive foreign key from another connection’s saved comment', async () => {
    const { author, reader } = await commentEditors('comments.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY);
        CREATE TABLE comments(doc INTEGER NOT NULL REFERENCES docs(id) ON DELETE RESTRICT)
    `);
    author.run('INSERT INTO docs VALUES (1)');
    const published = author.head;
    reader.run('INSERT INTO comments VALUES (1)');
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
    let undone = false;
    try { undone = author.undo(); }
    catch { /* A foreign-key rejection preserves the published document. */ }
    expect({ undone, head: reader.head, violations: reader.all('PRAGMA foreign_key_check') })
        .toEqual({ undone: false, head: published, violations: [] });
    expect(reader.all('SELECT doc FROM comments')).toEqual([{ doc: 1 }]);
});

test.each(['VIRTUAL', 'STORED'])('undo preserves comments referencing a %s generated document key', async (storage) => {
    const { author, reader } = await commentEditors(storage + '.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT, slug TEXT AS (lower(title)) ${storage} UNIQUE);
        CREATE TABLE comments(slug TEXT REFERENCES docs(slug) ON UPDATE RESTRICT);
        INSERT INTO docs(id, title) VALUES (1, 'Old')
    `);
    author.run("UPDATE docs SET title = 'New' WHERE id = 1");
    reader.run("INSERT INTO comments VALUES ('new')");
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
    const published = author.head;
    expect(() => author.undo()).toThrow();
    expect(reader.head).toBe(published);
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
});

test.each(['undo', 'goto'])('a rejected %s keeps the next comment on the last inserted document', async (operation) => {
    const { author, reader } = await commentEditors(operation + '-rowid.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY);
        CREATE TABLE comments(doc INTEGER REFERENCES docs(id));
        INSERT INTO docs VALUES (1)
    `);
    author.run('INSERT INTO docs VALUES (42)');
    reader.run('INSERT INTO comments VALUES (42)');
    expect(author.get('SELECT last_insert_rowid() AS id')).toEqual({ id: 42 });
    expect(() => operation === 'undo' ? author.undo() : author.goto(999)).toThrow(HistoryError);
    author.run('INSERT INTO comments VALUES (last_insert_rowid())');
    expect(reader.all('SELECT doc FROM comments ORDER BY rowid')).toEqual([{ doc: 42 }, { doc: 42 }]);
});

test('compressing the older branch preserves which document redo opens at the fork', async () => {
    const { alice, bob } = await editors('branch-redo.db');
    const fork = alice.head;
    alice.run(save, ['Alice']);
    const aliceBranch = alice.head;
    bob.goto(fork);
    bob.run(save, ['Bob']);
    const bobBranch = bob.head;
    alice.goto(aliceBranch);
    alice.run(save, ['Alice revised']);
    bob.goto(fork);

    expect(bob.redo()).toBe(true);
    expect(bob.head).toBe(bobBranch);
    bob.goto(fork);
    expect(alice.compress('strong')).toBe(1);
    expect(bob.redo()).toBe(true);
    expect({ version: bob.head, doc: bob.get(read) }).toEqual({ version: bobBranch, doc: { body: 'Bob' } });
});

test('undo restores unchecked import history for two tracked tables', async () => {
    const path = join(dir, 'import.db');
    const options: OpenOptions = { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY); CREATE TABLE comments(id INTEGER PRIMARY KEY, doc INTEGER REFERENCES docs(id))');
        m.track('docs');
        m.track('comments');
    }] };
    const source = await openTestDriver(path), target = await openTestDriver(path);
    source.exec('PRAGMA foreign_keys = OFF');
    target.exec('PRAGMA foreign_keys = ON');
    const importer = openHistory(source, options), editor = openHistory(target, options);

    importer.run('INSERT INTO comments VALUES (1, 42)');
    const imported = importer.head;
    const originalViolations = importer.all('PRAGMA foreign_key_check');
    expect(originalViolations).toHaveLength(1);
    editor.run('INSERT INTO docs VALUES (42)');
    expect(editor.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(() => editor.run('DELETE FROM docs WHERE id = 42')).toThrow(/foreign key/i);
    expect(editor.undo()).toBe(true);
    expect(editor.head).toBe(imported);
    expect(editor.all('PRAGMA foreign_key_check')).toEqual(originalViolations);
});

test('undo distinguishes foreign-key tables with different non-ASCII names', async () => {
    const { author, reader } = await commentEditors('accent.db', `
        CREATE TABLE "Éditions"(id INTEGER PRIMARY KEY);
        CREATE TABLE "éditions"(doc INTEGER REFERENCES "Éditions"(id) ON DELETE RESTRICT)
    `, 'Éditions');
    author.run('INSERT INTO "Éditions" VALUES (42)');
    reader.run('INSERT INTO "éditions" VALUES (42)');
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
    const published = author.head;
    expect(() => author.undo()).toThrow(HistoryError);
    expect(reader.head).toBe(published);
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
});

test('undo rejects deleting a search entry bookmarked by another editor', async () => {
    const { author, reader } = await commentEditors('bookmarks.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY);
        CREATE TABLE search(doc INTEGER PRIMARY KEY);
        CREATE TABLE bookmarks(doc INTEGER REFERENCES search(doc) ON DELETE RESTRICT);
        CREATE TRIGGER index_add AFTER INSERT ON docs BEGIN INSERT INTO search VALUES (new.id); END;
        CREATE TRIGGER index_move AFTER UPDATE ON docs BEGIN UPDATE search SET doc = new.id WHERE doc = old.id; END;
        CREATE TRIGGER index_remove AFTER DELETE ON docs BEGIN DELETE FROM search WHERE doc = old.id; END;
    `, 'docs', ['index_add', 'index_move', 'index_remove']);
    author.run('INSERT INTO docs VALUES (42)');
    reader.run('INSERT INTO bookmarks VALUES (42)');
    const published = author.head;
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(() => author.run('DELETE FROM docs WHERE id = 42')).toThrow(/foreign key/i);
    expect(() => author.undo()).toThrow(HistoryError);
    expect(reader.head).toBe(published);
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
});

test.each(['main', 'temp'])('undo checks projection changes queued through %s.rename_queue', async (schema) => {
    const { author, reader } = await commentEditors('queue-' + schema + '.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, slug TEXT);
        CREATE TABLE search_rows(slug TEXT);
        CREATE TABLE card_index(slug TEXT PRIMARY KEY);
        CREATE TABLE bookmarks(slug TEXT REFERENCES card_index(slug) ON UPDATE RESTRICT);
        CREATE TABLE ${schema}.rename_queue(previous TEXT, replacement TEXT);
        INSERT INTO docs VALUES (1, 'draft');
        INSERT INTO search_rows VALUES ('draft');
        INSERT INTO card_index VALUES ('draft');
        CREATE TRIGGER index_rename AFTER UPDATE OF slug ON docs
          BEGIN UPDATE search_rows SET slug = new.slug WHERE slug = old.slug; END;
        CREATE TEMP TRIGGER enqueue AFTER UPDATE ON main.search_rows
          BEGIN INSERT INTO rename_queue VALUES (old.slug, new.slug); END;
        CREATE TEMP TRIGGER deliver AFTER INSERT ON ${schema}.rename_queue
          BEGIN UPDATE card_index SET slug = new.replacement WHERE slug = new.previous; END;
    `, 'docs', ['index_rename']);
    author.run("UPDATE docs SET slug = 'released' WHERE id = 1");
    reader.run("INSERT INTO bookmarks VALUES ('released')");
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(() => author.undo()).toThrow(HistoryError);
    expect(reader.all('PRAGMA foreign_key_check')).toEqual([]);
});

test.each([false, true])('a failed rename preserves another source’s search entry (compressed=%s)', async (compressed) => {
    const { author, reader } = await commentEditors('search-unique-' + compressed + '.db', `
        CREATE TABLE docs(id INTEGER PRIMARY KEY, slug TEXT);
        CREATE TABLE search(id INTEGER PRIMARY KEY, slug TEXT UNIQUE);
        INSERT INTO docs VALUES (1, 'original');
        INSERT INTO search SELECT * FROM docs;
        CREATE TRIGGER index_add AFTER INSERT ON docs BEGIN INSERT OR REPLACE INTO search VALUES (new.id, new.slug); END;
        CREATE TRIGGER index_remove AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END;
        CREATE TRIGGER index_rename AFTER UPDATE ON docs BEGIN UPDATE search SET slug = new.slug WHERE id = old.id; END;
    `, 'docs', ['index_add', 'index_remove', 'index_rename']);
    const original = author.head;
    for (const slug of ['draft', 'published']) author.run('UPDATE docs SET slug = ?', [slug]);
    if (compressed) expect(author.compress('strong')).toBe(1);
    reader.run("INSERT INTO search VALUES (2, 'original')");
    const read = 'SELECT id, slug FROM search ORDER BY id';
    const before = reader.all(read), head = author.head;
    try { author.goto(original); }
    catch (err) { expect(String(err)).toContain('UNIQUE constraint failed: search.slug'); }
    expect({ head: author.head, entries: reader.all(read) }).toEqual({ head, entries: before });
});
