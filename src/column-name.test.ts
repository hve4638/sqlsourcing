import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('a constructor column uses the default tracking grade', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE cars (id INTEGER PRIMARY KEY, constructor TEXT)');
        m.track('cars');
    }] });
    db.run("INSERT INTO cars VALUES (1, 'Volvo')");
    db.undo();
    expect(db.all('SELECT * FROM cars')).toEqual([]);
});
