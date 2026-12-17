import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each(['column_info', 'pragma_table_xinfo', 'pragma_foreign_key_list'])(
    'an unrelated table named %s permits tracking and undo', async name => {
        const driver = await openTestDriver();
        driver.exec('PRAGMA foreign_keys = ON');
        const db = openHistory(driver, { migrations: [m => {
            m.exec(`CREATE TABLE "${name}"(name TEXT);
                    CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT DEFAULT 'draft');
                    INSERT INTO docs(id) VALUES (1)`);
            m.track('docs');
        }] });
        db.run("UPDATE docs SET body = 'published' WHERE id = 1");
        expect(db.undo()).toBe(true);
        expect(db.get('SELECT body FROM docs')).toEqual({ body: 'draft' });
    },
);
