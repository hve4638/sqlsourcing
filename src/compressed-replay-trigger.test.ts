import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('a replay trigger keeps the title cache in sync after compression', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`
            CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT);
            INSERT INTO docs VALUES (1, 'a');
            CREATE TABLE cache (title TEXT);
            INSERT INTO cache VALUES ('a');
            CREATE TRIGGER rename AFTER UPDATE OF title ON docs
            BEGIN UPDATE cache SET title = NEW.title; END;
        `);
        m.track('docs');
        m.replayTrigger('rename');
    }] });
    const base = db.head;
    for (const title of ['b', 'c']) db.run('UPDATE docs SET title = ?', [title]);
    db.compress('strong');
    db.goto(base);
    expect(db.get('SELECT docs.title, cache.title AS cached FROM docs, cache'))
        .toEqual({ title: 'a', cached: 'a' });
});
