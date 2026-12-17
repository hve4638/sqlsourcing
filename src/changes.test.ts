import { expect, test } from 'vitest';
import { openHistory } from './index';
import { isBun, openTestDriver } from './regression-test-helpers';

test('a SELECT with a CTE reports zero changes when binding a read-only getter', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => m.exec('CREATE TABLE recent_docs(id INTEGER)')] });
    const counts = db.transaction(() => {
        db.run('INSERT INTO recent_docs VALUES (7)');
        const params = { get $id() { return 7; } };
        return ['SELECT $id', 'WITH doc AS (SELECT $id AS id) SELECT id FROM doc']
            .map(sql => db.run(sql, [params]).changes);
    });
    expect(counts).toEqual([0, 0]);
});

test('a conditional save after a leading semicolon reports the successful write', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO docs VALUES (1, 'draft')");
        m.track('docs');
    }] });
    const save = "; UPDATE docs SET title = 'published' WHERE id = 1 AND title = 'draft'";
    const first = db.run(save).changes;
    const retry = db.run(save).changes;
    expect(db.get('SELECT title FROM docs WHERE id = 1')).toEqual({ title: 'published' });
    expect([first, retry]).toEqual([1, 0]);
});

test('creating an empty FTS5 index reports zero changed document rows', async () => {
    const counts: number[] = [];
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        const create = 'CREATE VIRTUAL TABLE IF NOT EXISTS docs_search USING fts5(title)';
        counts.push(m.run(create).changes);
        counts.push(m.run(create).changes);
    }] });
    expect(db.get('SELECT count(*) AS n FROM docs_search')).toEqual({ n: 0 });
    expect(counts).toEqual([0, 0]);
});

test('an index that already exists reports zero changes after a migration insert', async () => {
    const counts: number[] = [];
    openHistory(await openTestDriver(), { migrations: [m => {
        const ensureIndex = 'CREATE INDEX IF NOT EXISTS titles ON docs(title)';
        m.exec('CREATE TABLE docs(title TEXT)');
        m.exec(ensureIndex);
        m.run("INSERT INTO docs VALUES ('draft'), ('published')");
        counts.push(m.run(ensureIndex).changes);
        m.run('DELETE FROM docs WHERE 0');
        counts.push(m.run(ensureIndex).changes);
    }] });
    expect(counts).toEqual([0, 0]);
});

test.skipIf(!isBun)('a repeated insert uses the SQL default for an omitted measurement', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE readings(id INTEGER PRIMARY KEY, value INTEGER)');
        m.track('readings');
    }] });
    const insert = 'INSERT INTO readings(value) VALUES (coalesce(?, 10))';
    db.run(insert, [25]);
    db.run(insert);
    db.run(insert + ' /* fresh statement */');
    expect(db.all('SELECT value FROM readings ORDER BY id')).toEqual([{ value: 25 }, { value: 10 }, { value: 10 }]);
});

test('run reports affected rows and SQL changes() reports them inside a transaction', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY); INSERT INTO docs VALUES (1), (2), (3), (4)');
        m.track('docs');
    }] });
    const result = db.run('DELETE FROM docs WHERE id <= 2');
    expect(result.changes).toBe(2);
    db.transaction(() => {
        db.run('DELETE FROM docs');
        expect(db.get('SELECT changes() AS n')).toEqual({ n: 2 });
    });
});
