import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('the same insert can be undone twice when a trigger normalizes the row', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`
            CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
            CREATE TRIGGER caps AFTER INSERT ON docs BEGIN
                UPDATE docs SET title = upper(NEW.title) WHERE id = NEW.id;
            END;
        `);
        m.track('docs');
    }] });
    for (let attempt = 0; attempt < 2; attempt++) {
        db.run("INSERT INTO docs VALUES (1, 'draft')");
        expect(db.get('SELECT title FROM docs')).toEqual({ title: 'DRAFT' });
        expect(db.undo()).toBe(true);
        expect(db.all('SELECT * FROM docs')).toEqual([]);
    }
});
