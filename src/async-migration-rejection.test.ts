import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';

test('catching the rejection of an async migration handles its late error', () => {
    const args = 'Bun' in globalThis ? ['-'] : ['--import', 'tsx', '--input-type=module', '-'];
    // Observe the runtime event without changing rejection handlers in the test runner.
    const probe = spawnSync(process.execPath, args, { encoding: 'utf8', input: `
        import { bunSqlite, nodeSqlite, openHistory } from './src/index.ts';
        const driver = 'Bun' in globalThis
            ? bunSqlite(new (await import('bun:sqlite')).Database(':memory:'))
            : nodeSqlite(new (await import('node:sqlite')).DatabaseSync(':memory:'));
        const errors = [];
        process.on('unhandledRejection', err => errors.push('unhandled ' + err.name));
        process.on('exit', () => {
            driver.close();
            console.log(JSON.stringify(errors));
        });
        try {
            openHistory(driver, { migrations: [async m => {
                await Promise.resolve();
                m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY)');
            }] });
        } catch (err) { errors.push('caught ' + err.name); }
    ` });
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual(['caught HistoryError']);
});
