import { expect, test, vi } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('olderThan preserves a recent version when the wall clock moves back', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT)');
        m.track('docs');
    }] });
    const clock = vi.spyOn(Date, 'now');
    try {
        clock.mockReturnValue(2000);
        db.run("INSERT INTO docs VALUES (1, 'a')");
        const recent = db.head;
        clock.mockReturnValue(1000);
        db.run("UPDATE docs SET title = 'b'");
        clock.mockReturnValue(2200);
        db.compress('strong', { olderThan: 500 });
        expect(db.versions().map(v => v.id)).toContain(recent);
    } finally {
        clock.mockRestore();
    }
});
