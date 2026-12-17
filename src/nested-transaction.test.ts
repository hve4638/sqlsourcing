import { openTestDriver } from './regression-test-helpers';
import { expect, test } from 'vitest';
import { HistoryError, openHistory } from './index';

test('a nested transaction rejects a Promise even if the outer callback returns void', async () => {
    const db = openHistory(await openTestDriver());
    expect(() => db.transaction(() => {
        db.transaction(() => Promise.resolve());
    })).toThrow(HistoryError);
});
