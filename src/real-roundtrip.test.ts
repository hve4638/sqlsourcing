import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('redo restores the exact REAL value SQLite stored', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE samples (id INTEGER PRIMARY KEY, value REAL)');
        m.track('samples');
    }] });
    db.run('INSERT INTO samples VALUES (1, ?)', [0.1 + 0.2]);
    const stored = db.get('SELECT value FROM samples');
    db.undo();
    db.redo();
    expect(db.get('SELECT value FROM samples')).toEqual(stored);
});

test.each([null, 1.5])('compression preserves a REAL column from a BOM-prefixed CSV header (initial %s)', async initial => {
    const amount = '"\uFEFFamount"';
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`CREATE TABLE samples (${amount} REAL, id INTEGER PRIMARY KEY)`);
        m.run('INSERT INTO samples VALUES (?, 1)', [initial]);
        m.track('samples');
    }] });
    const read = () => db.get(`SELECT ${amount} AS amount FROM samples WHERE id = 1`);
    for (const value of [2.5, 3.5]) db.run(`UPDATE samples SET ${amount} = ? WHERE id = 1`, [value]);
    expect(read()).toEqual({ amount: 3.5 });
    expect(db.compress('strong')).toBe(1);
    expect(db.undo()).toBe(true);
    expect(read()).toEqual({ amount: initial });
    expect(db.redo()).toBe(true);
    expect(read()).toEqual({ amount: 3.5 });
});
