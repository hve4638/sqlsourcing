import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('redo preserves TEXT produced by json_object()', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)');
        m.track('notes');
    }] });
    db.run("INSERT INTO notes VALUES (1, json_object('x', 1))");
    const stored = db.get('SELECT body FROM notes');
    expect(stored).toEqual({ body: '{"x":1}' });
    db.undo();
    db.redo();
    expect(db.get('SELECT body FROM notes')).toEqual(stored);
});
