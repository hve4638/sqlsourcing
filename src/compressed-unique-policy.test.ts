import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each(['ABORT', 'FAIL', 'IGNORE', 'ROLLBACK', 'REPLACE'])('a slug swap can be replayed after compression with UNIQUE ON CONFLICT %s', async (policy) => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, slug TEXT UNIQUE ON CONFLICT ${policy});
                INSERT INTO docs VALUES (1, 'a'), (2, 'b')`);
        m.track('docs');
    }] });
    const base = db.head;
    const rows = () => db.all('SELECT id, slug FROM docs ORDER BY id');
    const original = rows();
    for (const [id, slug] of [[1, 'spare'], [2, 'a'], [1, 'b']]) db.run('UPDATE docs SET slug = ? WHERE id = ?', [slug, id]);
    const tip = db.head, swapped = rows();
    const roundTrip = () => {
        db.goto(base);
        expect(rows()).toEqual(original);
        db.goto(tip);
        expect(rows()).toEqual(swapped);
    };
    roundTrip();
    expect(db.compress('strong')).toBe(2);
    roundTrip();
});
