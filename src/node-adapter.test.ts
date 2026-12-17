import { isBun } from './regression-test-helpers';
import { expect, test } from 'vitest';
import { nodeSqlite } from './index';

test.skipIf(isBun)('the public node adapter accepts a DatabaseSync connection', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const driver = nodeSqlite(new DatabaseSync(':memory:'));
    try { expect(driver.get('SELECT 1 AS n')).toEqual({ n: 1 }); }
    finally { driver.close(); }
});
