import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('a bulk import and one following insert compress into a single version', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY)');
        m.track('docs');
    }] });
    db.run(`WITH RECURSIVE ids(id) AS (
        VALUES (1) UNION ALL SELECT id + 1 FROM ids WHERE id < 150000
    ) INSERT INTO docs SELECT id FROM ids`);
    db.run('INSERT INTO docs VALUES (150001)');
    expect(db.compress('strong')).toBe(1);
    expect(db.get('SELECT count(*) AS n FROM docs')).toEqual({ n: 150001 });
}, 30_000);
