import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('undo uses the composite primary key collation to distinguish two document slugs', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`CREATE TABLE docs(space INTEGER, slug TEXT COLLATE NOCASE,
                    PRIMARY KEY (space, slug COLLATE BINARY));
                INSERT INTO docs VALUES (1, 'Report')`);
        m.track('docs');
    }] });
    db.run("INSERT INTO docs VALUES (1, 'report')");
    expect(db.undo()).toBe(true);
    expect(db.all('SELECT slug FROM docs')).toEqual([{ slug: 'Report' }]);
});
