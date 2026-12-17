// Run with node proto/history-list-contention.mjs.
// Add --recent-only to measure maintenance when every edit is in the retention window.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { once } from 'node:events';
import { tsImport } from 'tsx/esm/api';

const { nodeSqlite, openHistory } = await tsImport('../src/index.ts', import.meta.url);

const migrations = [m => {
    m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs VALUES(1, 'initial')");
    m.track('docs');
}];
const save = 'UPDATE docs SET body = ? WHERE id = 1';
const recent = { olderThan: 3_600_000, maxChanges: 2 };
function connection(path) {
    const driver = nodeSqlite(new DatabaseSync(path));
    driver.exec('PRAGMA synchronous=NORMAL');
    return driver;
}

if (!isMainThread) {
    const driver = connection(workerData.path);
    let armed = false;
    const db = openHistory({ ...driver, exec(sql) {
        driver.exec(sql);
        if (armed && sql === 'BEGIN IMMEDIATE') parentPort.postMessage('locked');
    } }, { migrations });
    try {
        armed = true;
        const start = performance.now();
        const removed = db.compress('strong', workerData.options);
        parentPort.postMessage({ removed, compressMs: performance.now() - start });
    } finally { db.close(); }
} else {
    const dir = mkdtempSync(join(tmpdir(), 'history-list-'));
    const path = join(dir, 'docs.db'), driver = connection(path);
    let worker;
    try {
        const recentOnly = process.argv.includes('--recent-only');
        driver.exec('PRAGMA journal_mode=WAL');
        const db = openHistory(driver, { migrations });
        for (let n = 1; n <= 30000; n++) {
            db.run(save, [String(n)], { label: `편집 ${n}` });
            if (recentOnly) {
                if ([1000, 10000, 30000].includes(n)) {
                    const samples = Array.from({ length: 5 }, () => {
                        const start = performance.now();
                        assert.equal(db.compress('strong', recent), 0);
                        return performance.now() - start;
                    }).sort((a,b) => a - b);
                    console.log({ recentEdits: n, removed: 0, medianMs: samples[2] });
                }
                continue;
            }
            if (n !== 10000 && n !== 30000) continue;
            const renderPage = () => db.versions().slice(-50);
            assert.equal(renderPage().at(-1).id, db.head);
            const samples = Array.from({ length: 7 }, () => {
                const start = performance.now();
                const page = renderPage();
                const ms = performance.now() - start;
                assert.equal(page[0].label, `편집 ${n - 49}`);
                return ms;
            }).sort((a, b) => a - b);
            console.log({ listedVersions: n + 1, displayRows: 50, medianMs: samples[3] });
        }
        const remembered = db.head - 1, tip = db.head;
        const timeout = recentOnly ? 20 : 40;
        driver.exec(`PRAGMA busy_timeout=${timeout}`);
        worker = new Worker(new URL(import.meta.url), { workerData: { path, options: recentOnly ? recent : undefined } });
        const [signal] = await once(worker, 'message');
        assert.equal(signal, 'locked');
        const done = once(worker, 'message');
        const seen = db.get('SELECT body FROM docs WHERE id = 1');
        assert.equal(seen.body, '30000');
        assert.equal(db.head, tip);
        let start = performance.now();
        let busy = false, retryMs = 0;
        try { assert.equal(db.run(save, ['after compression']).changes, 1); }
        catch (err) {
            if (!/locked|busy/i.test(err.message)) throw err;
            busy = true;
        }
        const firstAttemptMs = performance.now() - start;
        if (busy) {
            driver.exec('PRAGMA busy_timeout=60000');
            start = performance.now();
            assert.equal(db.run(save, ['after compression']).changes, 1);
            retryMs = performance.now() - start;
        }
        const [result] = await done;
        assert.equal(result.removed, recentOnly ? 0 : 29999);
        if (recentOnly) assert.equal(db.view(remembered, () => db.get('SELECT body FROM docs').body), '29999');
        else {
            assert(busy);
            assert.throws(() => db.goto(remembered), /없다/);
        }
        assert.equal(db.get('SELECT body FROM docs WHERE id = 1').body, 'after compression');
        console.log({ ...result, busy, firstAttemptMs, retryMs, readDuringCompress: seen.body });
    } finally {
        if (worker) await worker.terminate();
        driver.close();
        rmSync(dir, { recursive: true, force: true });
    }
}
