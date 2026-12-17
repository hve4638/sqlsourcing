import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each(['slug', 'body'])('a UTF-16 save point preserves U+FFFF in the document %s', async column => {
    const driver = await openTestDriver();
    driver.exec("PRAGMA encoding = 'UTF-16le'");
    const db = openHistory(driver, { migrations: [m => {
        m.exec(`CREATE TABLE docs(slug TEXT PRIMARY KEY, body TEXT);
                INSERT INTO docs VALUES ('draft', 'first');
                UPDATE docs SET ${column} = CAST(x'4100FFFF' AS TEXT)`);
        m.track('docs');
    }] });
    const bytes = () => db.get(`SELECT hex(${column}) AS bytes FROM docs`);
    expect(bytes()).toEqual({ bytes: '4100FFFF' });
    const original = db.savePoint('import');
    db.run("UPDATE docs SET body = 'edited'");
    db.goto(original.version);
    expect(bytes()).toEqual({ bytes: '4100FFFF' });
});

test.each([false, true])('restoring imported TEXT preserves its bytes (compressed=%s)', async (compressed) => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES (1, CAST(x'80' AS TEXT))");
        m.track('docs');
    }] });
    const original = db.head;
    const bytes = 'SELECT typeof(body) AS storage, hex(body) AS bytes FROM docs';
    expect(db.get(bytes)).toEqual({ storage: 'text', bytes: '80' });
    db.run("UPDATE docs SET body = 'draft'");
    db.run("UPDATE docs SET body = 'final'");
    if (compressed) expect(db.compress('strong')).toBe(1);
    db.goto(original);
    expect(db.get(bytes)).toEqual({ storage: 'text', bytes: '80' });
});

test.each([false, true])('a renamed TEXT key stays separate from a BLOB key with the same bytes (compressed=%s)', async (compressed) => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec("CREATE TABLE docs(id TEXT PRIMARY KEY, body TEXT); INSERT INTO docs VALUES ('a', 'alpha'), (x'80', 'blob')");
        m.track('docs');
    }] });
    const rows = () => db.all('SELECT typeof(id) AS kind, hex(id) AS bytes, body FROM docs ORDER BY kind');
    const base = db.head, before = rows();
    db.run("UPDATE docs SET id = CAST(x'80' AS TEXT) WHERE id = 'a'");
    db.run("UPDATE docs SET body = 'updated blob' WHERE id = x'80'");
    const tip = db.head, after = rows();
    if (compressed) db.compress('strong');
    db.goto(base);
    const restored = rows();
    db.goto(tip);
    expect([restored, rows()]).toEqual([before, after]);
});
