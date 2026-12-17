import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { openHistory, type OpenOptions } from './index';
import { openTestDriver } from './regression-test-helpers';

const dir = mkdtempSync(join(tmpdir(), 'table-replay-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('an editor with a local outbox sees the version that its document save commits', async () => {
    const path = join(dir, 'outbox.db');
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'draft')");
        m.track('docs');
    }] };
    const reader = openHistory(await openTestDriver(path), options);
    const driver = await openTestDriver(path);
    driver.exec('CREATE TEMP TABLE outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT)');
    const writer = openHistory(driver, options);
    const during = writer.transaction(() => {
        writer.run("UPDATE docs SET body = 'published'");
        return { head: writer.head, ids: writer.versions().map(v => v.id) };
    });
    expect(reader.get('SELECT body FROM docs')).toEqual({ body: 'published' });
    expect(during).toEqual({ head: reader.head, ids: reader.versions().map(v => v.id) });
});

test('undo by another editor keeps a calendar edit out of the local notification list', async () => {
    const path = join(dir, 'calendar.db');
    const options: OpenOptions = { migrations: [m => {
        m.exec('CREATE TABLE events(id INTEGER PRIMARY KEY, "begin" TEXT); INSERT INTO events VALUES (1, \'09:00\')');
        m.track('events');
    }] };
    const writer = openHistory(await openTestDriver(path), options);
    const connection = await openTestDriver(path);
    connection.exec(`
        CREATE TEMP TABLE events(id INTEGER PRIMARY KEY);
        CREATE TEMP TABLE notifications(time TEXT);
        CREATE TEMP TRIGGER notify_start AFTER UPDATE OF "begin" ON main.events
          BEGIN INSERT INTO notifications VALUES (NEW."begin"); END;
    `);
    const reviewer = openHistory(connection, options);
    writer.run('UPDATE events SET "begin" = ?', ['10:00']);
    expect(reviewer.undo()).toBe(true);
    expect(writer.get('SELECT "begin" FROM events')).toEqual({ begin: '09:00' });
    expect(reviewer.all('SELECT time FROM temp.notifications')).toEqual([]);
});

test('undo on a connection with a TEMP staging table restores the shared document', async () => {
    const path = join(dir, 'docs.db');
    const options: OpenOptions = { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, 'original')");
        m.track('docs');
    }] };
    const writer = openHistory(await openTestDriver(path), options);
    const stagingConnection = await openTestDriver(path);
    stagingConnection.exec("CREATE TEMP TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO temp.docs VALUES (1, 'staged')");
    const reviewer = openHistory(stagingConnection, options);
    const base = writer.head;
    writer.run("UPDATE main.docs SET body = 'published' WHERE id = 1");
    expect(reviewer.undo()).toBe(true);
    expect(writer.head).toBe(base);
    expect({
        shared: writer.get('SELECT body FROM main.docs'),
        staged: reviewer.get('SELECT body FROM temp.docs'),
    }).toEqual({ shared: { body: 'original' }, staged: { body: 'staged' } });
});

test.each(['local_refresh', 'refresh'])('undo does not replay the connection-local audit trigger %s', async (name) => {
    const path = join(dir, name + '.db');
    const options: OpenOptions = { migrations: [m => {
        m.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE search(title TEXT);
                CREATE TABLE audit(id INTEGER PRIMARY KEY, title TEXT);
                INSERT INTO docs VALUES (1, 'original');
                INSERT INTO search SELECT title FROM docs;
                CREATE TRIGGER refresh AFTER UPDATE ON docs BEGIN UPDATE search SET title = new.title; END;`);
        m.track('docs');
        m.track('audit');
        m.replayTrigger('refresh');
    }] };
    const writer = openHistory(await openTestDriver(path), options);
    const connection = await openTestDriver(path);
    connection.exec(`CREATE TEMP TRIGGER ${name} AFTER UPDATE ON main.docs BEGIN INSERT INTO audit(title) VALUES (new.title); END`);
    const reviewer = openHistory(connection, options);
    const original = writer.head;
    writer.run("UPDATE docs SET title = 'published'");
    expect(writer.all('SELECT title FROM audit')).toEqual([]);
    expect(reviewer.undo()).toBe(true);
    expect(writer.head).toBe(original);
    expect(writer.get('SELECT title FROM search')).toEqual({ title: 'original' });
    expect(writer.all('SELECT title FROM audit')).toEqual([]);
});
