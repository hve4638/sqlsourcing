import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each([499, 1000, 1001])('a table with %i composite key columns can be tracked', async width => {
    const keys = Array.from({ length: width }, (_, i) => `k${i}`).join(', ');
    const driver = await openTestDriver();
    driver.exec(`CREATE TABLE readings(${keys}, value, PRIMARY KEY (${keys})) WITHOUT ROWID`);
    expect(() => openHistory(driver, { migrations: [m => m.track('readings')] })).not.toThrow();
});

test('a tracked table with 250 measurement columns can undo an update', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        const columns = Array.from({ length: 250 }, (_, i) => `value_${i} INTEGER`);
        m.exec(`CREATE TABLE readings(id INTEGER PRIMARY KEY, ${columns.join(', ')})`);
        m.track('readings');
    }] });
    db.run('INSERT INTO readings(id, value_249) VALUES (1, 7)');
    db.run('UPDATE readings SET value_249 = 8');
    db.undo();
    expect(db.get('SELECT value_249 FROM readings')).toEqual({ value_249: 7 });
});
