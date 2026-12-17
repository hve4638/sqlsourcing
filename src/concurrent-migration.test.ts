import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { openHistory, type Migration, type OpenOptions } from './index';
import { openTestDriver } from './regression-test-helpers';

const dir = mkdtempSync(join(tmpdir(), 'migration-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('an open reader sees a column added by another connection in its next SELECT *', async () => {
    const path = join(dir, 'reader.db');
    const first: Migration = m => {
        m.exec("CREATE TABLE docs(body TEXT); INSERT INTO docs VALUES ('draft')");
    };
    const reader = openHistory(await openTestDriver(path), { migrations: [first] });
    const query = 'SELECT * FROM docs';
    expect(reader.get(query)).toEqual({ body: 'draft' });

    const writer = openHistory(await openTestDriver(path), { migrations: [
        first, m => m.exec("ALTER TABLE docs ADD COLUMN title TEXT DEFAULT 'untitled'"),
    ] });
    expect(writer.get(query)).toEqual({ body: 'draft', title: 'untitled' });
    expect(reader.get('SELECT title FROM docs')).toEqual({ title: 'untitled' });
    expect(reader.get(query)).toEqual(writer.get(query));
});

test('an open reader sees a column renamed by case in the same explicit SELECT', async () => {
    const path = join(dir, 'column-spelling.db');
    const first: Migration = m => m.exec("CREATE TABLE docs(title TEXT); INSERT INTO docs VALUES ('draft')");
    const reader = openHistory(await openTestDriver(path), { migrations: [first] });
    const query = 'SELECT title FROM docs';
    expect(reader.get(query)).toEqual({ title: 'draft' });

    const writer = openHistory(await openTestDriver(path), { migrations: [
        first, m => m.exec('ALTER TABLE docs RENAME COLUMN title TO Title'),
    ] });
    expect(writer.get(query)).toEqual({ Title: 'draft' });
    expect(reader.get(query)).toEqual(writer.get(query));
});

test('two openers apply the same migration once', async () => {
    const path = join(dir, 'notes.db');
    const first = await openTestDriver(path);
    const second = await openTestDriver(path);
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE IF NOT EXISTS notes(body TEXT); INSERT INTO notes VALUES ('welcome')");
    }] };

    // The second opener commits just before the first acquires its migration lock.
    let begins = 0;
    const db = openHistory({ ...first, exec(sql) {
        if (sql === 'BEGIN IMMEDIATE' && ++begins === 2) openHistory(second, options);
        first.exec(sql);
    } }, options);
    if (begins < 2) openHistory(second, options);
    expect(db.all('SELECT body FROM notes')).toEqual([{ body: 'welcome' }]);
});
