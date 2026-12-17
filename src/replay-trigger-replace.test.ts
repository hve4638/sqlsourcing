import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each([false, true])('restoring a document also replaces its search entry (compressed=%s)', async (compressed) => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE search(id INTEGER PRIMARY KEY, title TEXT);
                INSERT INTO docs VALUES (1, 'original');
                INSERT INTO search SELECT * FROM docs;
                CREATE TRIGGER index_update AFTER UPDATE ON docs BEGIN INSERT OR REPLACE INTO search VALUES (new.id, new.title); END;
                CREATE TRIGGER index_insert AFTER INSERT ON docs BEGIN INSERT INTO search VALUES (new.id, new.title); END;
                CREATE TRIGGER index_delete AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END;`);
        m.track('docs');
        for (const name of ['index_update', 'index_insert', 'index_delete']) m.replayTrigger(name);
    }] });
    const original = db.head;
    for (const title of ['draft', 'published']) db.run('UPDATE docs SET title = ? WHERE id = 1', [title]);
    const contents = 'SELECT docs.title, search.title AS indexed FROM docs JOIN search USING (id)';
    expect(db.get(contents)).toEqual({ title: 'published', indexed: 'published' });
    if (compressed) expect(db.compress('strong')).toBe(1);
    db.goto(original);
    expect(db.get(contents)).toEqual({ title: 'original', indexed: 'original' });
});
