import { expect, test } from 'vitest';
import { betterSqlite3, bunSqlite, openHistory } from './index';
import { isBun } from './regression-test-helpers';

async function openWithBigInts() {
    if (isBun) {
        const moduleName = 'bun:sqlite';
        const { Database } = await import(moduleName);
        return bunSqlite(new Database(':memory:', { safeIntegers: true }));
    }
    const { default: Database } = await import('better-sqlite3');
    return betterSqlite3(new Database(':memory:').defaultSafeIntegers(true));
}

test('undo works when the driver returns SQLite integers as bigint', async () => {
    const driver = await openWithBigInts();
    try {
        const db = openHistory(driver, { migrations: [m => {
            m.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY)');
            m.track('notes');
        }] });
        db.run('INSERT INTO notes VALUES (9007199254740993)');
        expect(db.get('SELECT id FROM notes')).toEqual({ id: 9007199254740993n });
        expect(db.undo()).toBe(true);
        expect(db.all('SELECT id FROM notes')).toEqual([]);
    } finally {
        driver.close();
    }
});
