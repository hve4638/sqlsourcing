import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('undo removes the inserted row from a table named L', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE L (id INTEGER PRIMARY KEY)');
        m.track('L');
    }] });
    db.run('INSERT INTO L VALUES (7)');
    db.undo();
    expect(db.all('SELECT id FROM L')).toEqual([]);
});
