// Run with node --import tsx proto/shared-sheet.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nodeSqlite, openHistory } from '../src/index.ts';

const columns = Array.from({ length: 256 }, (_, i) => `c${i}`);
const rowCount = 1000, edits = 64, editedRows = 8;
const migrations = [m => {
    m.exec(`CREATE TABLE sheet(id INTEGER PRIMARY KEY, ${columns.map(c => c + ' INTEGER DEFAULT 0').join(', ')});
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ${rowCount})
        INSERT INTO sheet(id) SELECT n FROM ids`);
    m.track('sheet');
}];

function elapsed(fn) {
    const start = performance.now();
    fn();
    return performance.now() - start;
}

function measure(path, width) {
    const writer = nodeSqlite(new DatabaseSync(path)), reader = nodeSqlite(new DatabaseSync(path));
    try {
        writer.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
        reader.exec('PRAGMA synchronous=NORMAL');
        const author = openHistory(writer, { migrations }), viewer = openHistory(reader, { migrations });
        const base = viewer.head;
        const edited = columns.slice(-width);
        const sql = `UPDATE sheet SET ${edited.map(c => c + ' = ?').join(', ')} WHERE id = ?`;
        const sample = () => viewer.all(`SELECT ${edited.join(', ')} FROM sheet WHERE id <= ${editedRows} ORDER BY id`);
        const before = sample();
        const writes = Array.from({ length: edits }, (_, i) => elapsed(() =>
            author.run(sql, [...Array(width).fill(i + 1), i % editedRows + 1])));
        const tip = author.head, after = sample();
        assert.notDeepEqual(before, after);
        const visit = (id, expected) => {
            const ms = elapsed(() => viewer.goto(id));
            assert.deepEqual(sample(), expected);
            return ms;
        };
        const back = visit(base, before), forward = visit(tip, after);
        const compress = elapsed(() => assert.equal(author.compress('strong'), edits - 1));
        const mergedBack = visit(base, before), mergedForward = visit(tip, after);
        writes.sort((a, b) => a - b);
        return { writeP50: writes[Math.ceil(edits * 0.50) - 1], writeP95: writes[Math.ceil(edits * 0.95) - 1],
            back, forward, compress, mergedBack, mergedForward };
    } finally {
        reader.close();
        writer.close();
    }
}

const dir = mkdtempSync(join(tmpdir(), 'shared-sheet-'));
try {
    for (const width of [1, 32]) {
        const runs = Array.from({ length: 3 }, (_, i) => measure(join(dir, `sheet-${width}-${i}.db`), width));
        const medianMs = Object.fromEntries(Object.keys(runs[0]).map(k =>
            [k, Number(runs.map(r => r[k]).sort((a, b) => a - b)[1].toFixed(2))]));
        console.log(JSON.stringify({ editedColumns: width, medianMs }));
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}
