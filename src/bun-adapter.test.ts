import { expect, test } from 'vitest';
import { bunSqlite } from './index';
import { isBun } from './regression-test-helpers';

for (const scenario of ['non-enumerable title', 'unused body getter']) {
    test.skipIf(!isBun)(`the Bun adapter matches native named binding (${scenario})`, async () => {
        const moduleName = 'bun:sqlite';
        const { Database } = await import(moduleName);
        const raw = new Database(':memory:');
        const driver = bunSqlite(raw);
        try {
            const params = scenario === 'non-enumerable title'
                ? Object.defineProperty({}, '$title', { value: 'draft' })
                : { $title: 'draft', get $body() { throw new Error('body was requested'); } };
            const sql = 'SELECT $title AS title';
            expect(raw.prepare(sql).get(params)).toEqual({ title: 'draft' });
            expect(driver.get(sql, [params])).toEqual({ title: 'draft' });
        } finally {
            driver.close();
        }
    });
}
