import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each([
    [false, 'FAIL'], [true, 'FAIL'],
    [false, 'ROLLBACK'], [true, 'ROLLBACK'],
] as const)('replay preserves the index and its error (compressed=%s, policy=%s)', async (compressed, policy) => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
                CREATE TABLE search(id INTEGER PRIMARY KEY, title TEXT, paused INTEGER DEFAULT 0);
                INSERT INTO docs VALUES (1, 'original');
                INSERT INTO search(id, title) SELECT id, title FROM docs;
                CREATE TRIGGER index_insert AFTER INSERT ON docs BEGIN INSERT INTO search(id, title) VALUES (new.id, new.title); END;
                CREATE TRIGGER index_delete AFTER DELETE ON docs BEGIN DELETE FROM search WHERE id = old.id; END;
                CREATE TRIGGER index_update AFTER UPDATE ON docs WHEN old.title IS NOT new.title BEGIN
                    SELECT RAISE(${policy}, 'index paused') WHERE (SELECT paused FROM search WHERE id = new.id);
                    UPDATE search SET title = new.title WHERE id = new.id;
                END;`);
        m.track('docs');
        for (const name of ['index_insert', 'index_delete', 'index_update']) m.replayTrigger(name);
    }] });
    const original = db.head;
    for (const title of ['draft', 'published']) db.run('UPDATE docs SET title = ?', [title]);
    if (compressed) expect(db.compress('strong')).toBe(1);
    const published = db.head;
    db.run('UPDATE search SET paused = 1');
    expect(() => db.goto(original)).toThrow('index paused');
    expect({ head: db.head, ...db.get('SELECT docs.title, search.title AS indexed FROM docs JOIN search USING(id)') })
        .toEqual({ head: published, title: 'published', indexed: 'published' });
});
