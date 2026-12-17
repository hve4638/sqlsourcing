import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('the NOCASE fix applies to new writes on a pre-upgrade database', async () => {
    const driver = await openTestDriver();
    driver.exec(readFileSync(new URL('./fixtures/v1-nocase.sql', import.meta.url), 'utf8'));
    const db = openHistory(driver, { migrations: [m => {
        m.exec("CREATE TABLE docs(title TEXT PRIMARY KEY COLLATE NOCASE); INSERT INTO docs VALUES('draft')");
        m.track('docs');
    }] });
    db.run("UPDATE docs SET title = 'Draft'");
    db.undo();
    expect(db.get('SELECT title FROM docs')).toEqual({ title: 'draft' });
});
