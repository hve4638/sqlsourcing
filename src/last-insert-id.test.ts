import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('default drivers return a number while SQL retains the exact large rowid', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO docs VALUES (9007199254740992, 'imported')");
        m.track('docs');
    }] });
    const { lastInsertRowid } = db.run("INSERT INTO docs(title) VALUES ('new')");
    expect(db.get('SELECT CAST(last_insert_rowid() AS TEXT) AS id')).toEqual({ id: '9007199254740993' });
    expect(lastInsertRowid).toBe(Number(9007199254740993n));
    expect(db.get('SELECT title FROM docs WHERE id = last_insert_rowid()')).toEqual({ title: 'new' });
});

test('installing history preserves the last document inserted on the connection', async () => {
    const driver = await openTestDriver();
    driver.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY); INSERT INTO docs VALUES (1), (42)');
    driver.exec('CREATE TABLE comments(doc INTEGER REFERENCES docs(id))');
    const db = openHistory(driver);
    db.run('INSERT INTO comments VALUES (last_insert_rowid())');
    expect(db.get('SELECT doc FROM comments')).toEqual({ doc: 42 });
});

test('the next application INSERT can refer to the preceding rowid', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY); CREATE TABLE refs(doc INTEGER)');
        m.track('docs');
    }] });
    db.run('INSERT INTO docs VALUES (42)');
    expect(db.get('SELECT last_insert_rowid() AS id')).toEqual({ id: 42 });
    db.run('INSERT INTO refs VALUES (last_insert_rowid())');
    expect(db.get('SELECT doc FROM refs')).toEqual({ doc: 42 });
});
