import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each([
    ['UTF-8', '\uFEFFdraft'],
    ['UTF-16le', 'draft'],
    ['UTF-16be', 'draft'],
    ['UTF-8', 'v\uFFFE\uFFFF'],
    ['UTF-16le', 'v\uFFFE\uFFFF'],
    ['UTF-16be', 'v\uFFFE\uFFFF'],
])('history names round-trip in a %s database (%j)', async (encoding, name) => {
    const driver = await openTestDriver();
    driver.exec(`PRAGMA encoding = '${encoding}'`);
    const db = openHistory(driver, { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY)');
        m.track('docs');
    }] });
    expect(db.get('PRAGMA encoding')).toEqual({ encoding });
    db.run('INSERT INTO docs VALUES (1)', [], { label: name });
    const point = db.savePoint(name);
    expect({ returned: point.name, listed: db.savePoints()[0]?.name, label: db.versions().at(-1)?.label })
        .toEqual({ returned: name, listed: name, label: name });
});
