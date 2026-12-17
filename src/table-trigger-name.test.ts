import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('track finds the audit table when a trigger has the same name', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`
            CREATE TABLE docs(id INTEGER PRIMARY KEY);
            CREATE TRIGGER audit AFTER INSERT ON docs BEGIN INSERT INTO audit VALUES (NEW.id); END;
            CREATE TABLE audit(id INTEGER PRIMARY KEY);
        `);
        m.track('audit');
    }] });
    db.run('INSERT INTO docs VALUES (1)');
    expect(db.all('SELECT id FROM audit')).toEqual([{ id: 1 }]);
    db.undo();
    expect(db.all('SELECT id FROM audit')).toEqual([]);
});
