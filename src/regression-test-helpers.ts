import { afterEach } from 'vitest';
import { bunSqlite, nodeSqlite, type Driver } from './index';

export const isBun = 'Bun' in globalThis;
const connections: Driver[] = [];
afterEach(() => {
    while (connections.length) connections.pop()!.close();
});

export async function openTestDriver(path = ':memory:'): Promise<Driver> {
    let driver: Driver;
    if (isBun) {
        const moduleName = 'bun:sqlite';
        const { Database } = await import(moduleName);
        driver = bunSqlite(new Database(path));
    } else {
        const { DatabaseSync } = await import('node:sqlite');
        driver = nodeSqlite(new DatabaseSync(path));
    }
    connections.push(driver);
    return driver;
}
