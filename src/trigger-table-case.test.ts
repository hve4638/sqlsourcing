import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('redo applies an audit row once when a trigger spells its table in uppercase', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`
            CREATE TABLE docs(id INTEGER PRIMARY KEY);
            CREATE TABLE audit(id INTEGER PRIMARY KEY);
            CREATE TRIGGER audit_insert AFTER INSERT ON DOCS
            BEGIN INSERT INTO audit VALUES (NEW.id); END;
        `);
        m.track('docs');
        m.track('audit');
    }] });
    db.run('INSERT INTO docs VALUES (1)');
    db.undo();
    expect(db.redo()).toBe(true);
    expect(db.all('SELECT id FROM audit')).toEqual([{ id: 1 }]);
});
