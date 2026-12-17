import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('a successful insert with an omitted text primary key can be undone', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE notes (slug TEXT PRIMARY KEY, body TEXT)');
        m.track('notes');
    }] });
    const base = db.head;
    try {
        db.run("INSERT INTO notes (body) VALUES ('draft')");
    } catch (error) {
        expect(String(error)).toMatch(/null/i);
        expect(db.head).toBe(base);
        expect(db.all('SELECT * FROM notes')).toEqual([]);
        return;
    }
    expect(db.undo()).toBe(true);
    expect(db.head).toBe(base);
    expect(db.all('SELECT * FROM notes')).toEqual([]);
});
