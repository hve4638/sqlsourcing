import { expect, test } from 'vitest';
import { openHistory, type Migration } from './index';
import { openTestDriver } from './regression-test-helpers';

test('opening the database does not commit an unfinished migration', async () => {
    const driver = await openTestDriver();
    const migrate: Migration = async m => {
        m.exec('CREATE TABLE drafts (id INTEGER PRIMARY KEY)');
        await Promise.resolve();
    };
    expect(() => openHistory(driver, { migrations: [migrate] })).toThrow();

    const db = openHistory(driver);
    expect(db.versions()).toEqual([]);
    expect(db.get("SELECT name FROM sqlite_schema WHERE name = 'drafts'")).toBeUndefined();
});
