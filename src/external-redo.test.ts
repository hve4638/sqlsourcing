import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDriver } from './regression-test-helpers';
import { afterAll, expect, test } from 'vitest';
import { openHistory } from './index';

const dir = mkdtempSync(join(tmpdir(), 'external-redo-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('removing a save point publishes a pending external edit on the next write', async () => {
    const path = join(dir, 'remove-point.db');
    const db = openHistory(await openTestDriver(path), { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT)');
        m.track('docs');
    }] });
    const point = db.savePoint('before import');
    const importer = await openTestDriver(path);
    importer.run("INSERT INTO docs VALUES (1, 'imported')");
    expect(db.head).toBe(point.version);

    db.removeSavePoint(point.id);
    expect(db.savePoints()).toEqual([]);
    expect(db.get('SELECT body FROM docs')).toEqual({ body: 'imported' });
    expect(db.versions().at(-1)).toMatchObject({ parent: point.version, kind: 'external' });
    expect(db.head).toBe(db.versions().at(-1)?.id);
});

test('redo selects the new external branch after returning to its parent', async () => {
    const path = join(dir, 'docs.db');
    const db = openHistory(await openTestDriver(path), { migrations: [m => {
        m.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY)');
        m.track('docs');
    }] });
    const fork = db.head;
    db.run('INSERT INTO docs VALUES (1)');
    db.undo();
    const external = await openTestDriver(path);
    external.exec('INSERT INTO docs VALUES (2)');
    const tip = db.savePoint('external').version;
    db.goto(fork);
    db.redo();
    expect(db.head).toBe(tip);
});
