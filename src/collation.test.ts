import { openTestDriver } from './regression-test-helpers';
import { expect, test } from 'vitest';
import { openHistory } from './index';

test('undo restores the spelling of a NOCASE column', async () => {
    const db = openHistory(await openTestDriver(), {
        migrations: [m => {
            m.exec("CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT COLLATE NOCASE); INSERT INTO docs VALUES (1, 'draft')");
            m.track('docs');
        }],
    });
    db.run("UPDATE docs SET title = 'Draft'");
    expect(db.get('SELECT title FROM docs')).toEqual({ title: 'Draft' });
    db.undo();
    expect(db.get('SELECT title FROM docs')).toEqual({ title: 'draft' });
});
