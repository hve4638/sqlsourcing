// 압축. 이어진 버전을 통째로 합친다. 남는 버전의 내용은 항상 정확하다.

import type { CompressLevel, Driver } from './types';
import { atomic, INT, keepRowid } from './sql';
import { tableInfo } from './schema';
import { absorbExternal, floorOf, headOf } from './versions';
import { BLOB_NEW, BLOB_OLD, compose, type ComposeHost, type Op, type Segment, type SourceLog } from './compose';

/** 이 등급 이상을 바꾼 버전은 앞 버전과 합치지 않는다. */
const BOUNDARY: Record<CompressLevel, number> = { weak: 1, strong: 2 };

interface VersionRow {
    id: number;
    parent: number;
    at: number;
    merged: number;
    grade: number | null;
    children: number;
    saved: number;
    /** 이 버전의 기록 줄 수. 한도가 없으면 세지 않고 0 이다. */
    logs: number;
}

/** 한도가 있을 때 버전을 한 번에 읽는 수. */
const PAGE = 1000;

/**
 * @param budget 읽을 기록 줄 수의 한도. 없으면 모든 버전을 한 번에 본다.
 */
export function compress(d: Driver, level: CompressLevel, olderThan: number | undefined, budget: number | undefined): number {
    return keepRowid(d, () => atomic(d, () => {
        absorbExternal(d);
        const head = headOf(d);
        const cutoff = olderThan === undefined ? Number.MAX_SAFE_INTEGER : Date.now() - olderThan;
        // 마지막 마이그레이션보다 앞의 기록은 그때의 스키마로 적혀 있어서 건드리지 않는다.
        let cursor: number | undefined = floorOf(d) + 1, removed = 0;
        // WHY: 한도가 있으면 한 번 훑어서 고른 버전이 모두 합칠 수 없는 것일 수 있다(`load` 가 거른다). 그때 0 을 돌려주면
        //      앱은 더 합칠 것이 없다고 본다. 하나라도 합치거나 끝까지 볼 때까지, 멈춘 자리에서 이어서 훑는다.
        //      멈춘 자리의 버전부터 다시 읽는다. 그 버전은 묶음의 나머지가 걸러져서 혼자 남았을 수 있고, 뒤의 버전과는 합칠 수 있다.
        while (removed === 0 && cursor !== undefined) {
            const found = scan(d, level, head, cutoff, cursor, budget);
            cursor = found.next;
            for (const chain of found.chains) {
                // 합칠 수 없는 버전은 건너뛰고, 그 앞과 뒤의 이어진 버전끼리 따로 합친다.
                let run: Loaded[] = [];
                const flush = (): void => {
                    if (run.length > 1) {
                        merge(d, run);
                        removed += run.length - 1;
                    }
                    run = [];
                };
                for (const v of chain) {
                    const logs = load(d, v.id);
                    if (logs) run.push({ v, logs });
                    else flush();
                }
                flush();
            }
        }
        return removed;
    }));
}

/**
 * `from` 부터의 버전을 id 순서로 훑어서 합칠 묶음을 고른다. 묶음은 이어진 버전들이고 오래된 순서다.
 * @returns `next` 는 한도를 채워서 멈춘 버전이다. 끝까지 봤으면 undefined 다.
 */
// WHY: 압축은 쓰기 잠금을 잡고 실행한다. 버전 3만 개를 한 번에 합치면 0.7초 동안 다른 연결이 쓰지 못한다.
//      걸리는 시간은 읽는 기록 줄 수에 비례하므로(줄당 20µs 쯤) 그 수로 끊는다. 버전 수로 끊으면, 이미 합친 버전에 계속
//      이어 붙일 때 호출마다 그 버전의 기록을 전부 다시 읽어서 한 번의 시간이 줄지 않는다.
//      버전을 훑는 일은 버전당 2µs 여서 쪽 단위로 읽다가 한도를 채우면 멈춘다.
function scan(d: Driver, level: CompressLevel, head: number, cutoff: number, from: number, budget: number | undefined): { chains: VersionRow[][]; next: number | undefined } {
    const page = budget === undefined ? -1 : PAGE;
    const byId = new Map<number, VersionRow>();
    // 끝 버전 -> 그 버전으로 합쳐질 버전들(오래된 순서, 끝 버전 포함)
    const chains = new Map<number, VersionRow[]>();
    let left = budget ?? Infinity;
    for (;;) {
        // WHY: `cutoff` 보다 최근인 버전은 합쳐지지도 않고 앞 버전을 흡수하지도 않으므로 읽지 않는다. 읽으면 버전마다 아래의
        //      하위 질의를 실행해서, 모든 버전이 보존 기간 안에 있는 3만 버전 파일에서 합칠 것이 없는 호출이 80ms 걸렸다.
        //      시계가 뒤로 조정되면 자식의 시각이 부모보다 이를 수 있다. 그때 부모는 읽히지 않아서 `byId` 에 없고 남는다.
        const versions = (d.all(`SELECT v.id, v.parent, v.at, v.merged,
            (SELECT max(grade) FROM _h_log WHERE version = v.id) AS grade,
            (SELECT count(*) FROM _h_versions c WHERE c.parent = v.id) AS children,
            EXISTS (SELECT 1 FROM _h_savepoints s WHERE s.version = v.id) AS saved,
            ${budget === undefined ? '0' : '(SELECT count(*) FROM _h_log WHERE version = v.id)'} AS logs
            FROM _h_versions v WHERE v.id >= ? AND v.at <= ? ORDER BY v.id LIMIT ?`, [from, cutoff, page]) as unknown as VersionRow[])
            // 드라이버가 정수를 bigint 로 줄 수 있다. 아래의 비교와 Map 조회는 number 를 전제로 한다.
            .map((v): VersionRow => ({ id: Number(v.id), parent: Number(v.parent), at: Number(v.at), merged: Number(v.merged),
                grade: v.grade === null ? null : Number(v.grade), children: Number(v.children), saved: Number(v.saved), logs: Number(v.logs) }));
        for (const v of versions) {
            from = v.id + 1;
            byId.set(v.id, v);
            const p = byId.get(v.parent);
            // 현재 위치, 갈림길, 이름 붙인 버전은 사라지면 안 된다. 마이그레이션 버전과 `cutoff` 보다 최근인 버전은 byId 에 없다.
            if (!p || p.id === head || p.children !== 1 || p.saved || (v.grade ?? 0) >= BOUNDARY[level]) continue;
            const chain = chains.get(p.id) ?? [p];
            // 새 묶음은 첫 버전의 기록도 읽는다. 한도에 들어가지 않는 버전은 묶지 않고, 그 버전에서 새 묶음이 시작될 수 있다.
            const cost = v.logs + (chain.length === 1 ? p.logs : 0);
            if (cost > left) continue;
            left -= cost;
            chains.delete(p.id);
            chain.push(v);
            chains.set(v.id, chain);
            if (left <= 0) return { chains: [...chains.values()], next: v.id };
        }
        if (page < 0 || versions.length < page) return { chains: [...chains.values()], next: undefined };
    }
}

/** 버전과 그 버전의 기록. */
interface Loaded { v: VersionRow; logs: SourceLog[] }

/** 이어진 버전들을 마지막 버전 하나로 합친다. */
function merge(d: Driver, run: Loaded[]): void {
    const chain = run.map((r) => r.v), tip = chain[chain.length - 1]!.id;
    const segments: Segment[] = run.map((r) => ({ merged: r.v.merged === 1, logs: r.logs }));
    const host: ComposeHost = {
        pkCols: (tbl) => tableInfo(d, tbl).pk,
        pkElems: (pk) => {
            // better-sqlite3 는 ?1 처럼 번호를 붙인 자리를 다르게 다뤄서 쓰지 않는다.
            const elems = d.all('SELECT (p.v -> j.key) AS t FROM (SELECT ? AS v) p, json_each(p.v) j ORDER BY j.key', [pk]) as { t: string }[];
            return elems.map((e) => e.t);
        },
        blobKey: (log, col) => {
            // 따로 둔 기본 키 값은 BLOB 이거나, JSON 을 거치지 못하는 글이다. 트리거가 pk 에 적는 표현과 같아야 한다.
            const key = d.get(`SELECT json_object(CASE typeof(value) WHEN 'text' THEN '$t' ELSE '$b' END, hex(value)) AS t
                FROM _h_blobs WHERE log = ? AND col = ? AND side = 1`, [log, col]) as { t: string };
            return key.t;
        },
        // WHY: SQLite 는 실수 0.0 과 -0.0 을 같다고 비교한다. 비교만 믿으면 0.0 을 다른 값으로 고쳤다가 -0.0 으로 고친 열을
        //      안 바뀐 것으로 보고 합친 기록에서 뺀다. 그러면 되돌려도 -0.0 이 남는다. SQL 에는 0 의 부호를 알아내는 방법이
        //      없다(CAST, quote, printf, JSON 이 모두 0.0 으로 적는다). 그래서 양끝이 실수 0 이면 같다고 보지 않고 남긴다.
        sameBlob: (col, beforeLog, afterLog) => {
            const row = d.get(`SELECT a.value IS b.value AND NOT (typeof(a.value) = 'real' AND a.value = 0) AS same FROM _h_blobs a, _h_blobs b
                WHERE a.log = ? AND a.col = ? AND a.side = 0 AND b.log = ? AND b.col = ? AND b.side = 1`, [beforeLog, col, afterLog, col]) as { same: number };
            return Number(row.same) === 1;
        },
    };
    const composed = compose(segments, host);

    // 새 기록의 id 는 예전 기록보다 항상 크다. 예전 것은 이 값 이하로 가려낸다.
    const last = Number((d.get('SELECT coalesce(max(id), 0) AS id FROM _h_log') as { id: number }).id);
    for (const c of composed) {
        const changes = `{${c.cells.map(([col, cell]) => `${JSON.stringify(col)}:[${cell.before},${cell.after}]`).join(',')}}`;
        const log = Number(d.run('INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES (?, ?, ?, ?, ?, json(?))',
            [tip, c.tbl, c.op, c.pk, c.grade, changes]).lastInsertRowid);
        for (const [col, cell] of c.cells) {
            if (cell.before === BLOB_OLD) d.run('UPDATE _h_blobs SET log = ? WHERE log = ? AND col = ? AND side = 0', [log, cell.beforeLog, col]);
            if (cell.after === BLOB_NEW) d.run('UPDATE _h_blobs SET log = ? WHERE log = ? AND col = ? AND side = 1', [log, cell.afterLog, col]);
        }
    }
    // WHY: 한 행의 변경이 서로 지워지면(값을 바꿨다가 되돌림, 넣었다가 지움) 합친 기록에서 그 행이 사라지고 등급도 함께 사라진다.
    //      그러면 다음 압축이 이 버전을 경계가 아닌 것으로 보고 앞 버전과 합친다. 합치기 전의 가장 높은 등급을
    //      변경이 없는 기록 한 줄로 남긴다. 이동은 이 줄을 읽지 않는다.
    // WHY: `Math.max(...배열)` 은 원소를 함수 인자로 넘긴다. 기록이 십만 줄을 넘으면 Node 에서 호출 스택 한도에 걸린다.
    const grade = chain.reduce((top, v) => Math.max(top, v.grade ?? 0), 0);
    if (grade > composed.reduce((top, c) => Math.max(top, c.grade), 0)) {
        d.run(`INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES (?, '', 'u', '[]', ?, '{}')`, [tip, grade]);
    }
    const first = chain[0]!;
    // WHY: 다시 실행 표시가 없는 갈림길에서는 id 가 가장 큰 자식으로 간다. 합치면 자식의 id 가 끝 버전의 id 로 커져서,
    //      더 오래된 가지가 가장 큰 자식이 될 수 있다. 합치기 전에 고르던 자식을 표시로 적어 둔다.
    d.run(`UPDATE _h_versions SET redo = (SELECT max(id) FROM _h_versions WHERE parent = ?) WHERE id = ?
        AND NOT EXISTS (SELECT 1 FROM _h_versions c WHERE c.id = _h_versions.redo AND c.parent = _h_versions.id)`, [first.parent, first.parent]);
    for (const v of chain) {
        d.run('DELETE FROM _h_blobs WHERE log IN (SELECT id FROM _h_log WHERE version = ? AND id <= ?)', [v.id, last]);
        d.run('DELETE FROM _h_log WHERE version = ? AND id <= ?', [v.id, last]);
        if (v.id !== tip) d.run('DELETE FROM _h_versions WHERE id = ?', [v.id]);
    }
    d.run('UPDATE _h_versions SET parent = ?, merged = 1 WHERE id = ?', [first.parent, tip]);
    // 다시 실행이 향하던 버전이 사라졌으면 그것을 흡수한 버전을 향하게 한다.
    d.run('UPDATE _h_versions SET redo = ? WHERE id = ? AND redo = ?', [tip, first.parent, first.id]);
}

/** JS 를 거치면 바이트가 달라졌을 수 있는 글인지 어림한다. 맞는지는 `damaged` 가 확인한다. */
// WHY: SQLite 의 TEXT 에는 UTF-8 이 아닌 바이트가 들어갈 수 있다. JS 문자열로 읽으면 node:sqlite 와 better-sqlite3 는
//      그 바이트를 U+FFFD 로 바꾸고, bun:sqlite 는 글 전체를 빈 글로 돌려준다. 그 문자열을 다시 쓰면 원래 바이트를 잃는다.
const suspicious = (s: string): boolean => s === '' || s.includes('�');

/** 기록 `log` 의 `what`(SQL 식)을 JS 로 읽은 글 `read` 가 저장된 바이트와 다른지. */
function damaged(d: Driver, log: number, what: string, params: unknown[], read: string): boolean {
    if (!suspicious(read)) return false;
    return Number((d.get(`SELECT CAST(? AS BLOB) IS CAST(${what} AS BLOB) AS s FROM _h_log WHERE id = ?`, [read, ...params, log]) as { s: number }).s) !== 1;
}

/**
 * 버전 하나의 기록을 읽는다. JS 로 옮길 수 없는 글 값은 SQL 안에서 `_h_blobs` 로 빼 두고 표시만 남긴다.
 * @returns 기본 키 값에 그런 글이 있어서 합칠 수 없는 버전이면 undefined
 */
// WHY: 기본 키 값은 빼 둘 수 없다. 합칠 때 키를 JS 에서 글로 비교하고, 빼 둔 값의 키 표현은 BLOB 키와 같아서
//      바이트가 같은 BLOB 키의 행과 구별되지 않는다.
function load(d: Driver, version: number): SourceLog[] | undefined {
    const rows = d.all(`SELECT l.id, l.tbl, l.op, l.pk, l.grade, j.key AS k, j.value -> 0 AS o, j.value -> 1 AS n
        FROM _h_log l, json_each(l.changes) j WHERE l.version = ${INT} ORDER BY l.id, j.id`, [version]) as unknown as
        { id: number; tbl: string; op: Op; pk: string; grade: number; k: string; o: string; n: string }[];
    const keys = new Map<string, string[]>();
    const isKey = (tbl: string, col: string): boolean => {
        let pk = keys.get(tbl);
        if (!pk) keys.set(tbl, pk = tableInfo(d, tbl).pk);
        return pk.includes(col);
    };
    const logs: SourceLog[] = [];
    for (const r of rows) {
        const id = Number(r.id);
        let log = logs[logs.length - 1];
        if (!log || log.id !== id) {
            if (damaged(d, id, 'pk', [], r.pk)) return undefined;
            logs.push(log = { id, tbl: r.tbl, op: r.op, pk: r.pk, grade: Number(r.grade), parts: [] });
        }
        const cell = (side: 0 | 1, read: string): string | undefined => {
            const path = `$."${r.k}"[${side}]`;
            if (!damaged(d, id, 'changes -> ?', [path], read)) return read;
            if (isKey(r.tbl, r.k)) return undefined;
            d.run(`INSERT INTO _h_blobs (log, col, side, value) SELECT id, ?, ${side}, json_extract(changes, ?) FROM _h_log WHERE id = ?`, [r.k, path, id]);
            d.run(`UPDATE _h_log SET changes = json_set(changes, ?, json_object('$b', ${side})) WHERE id = ?`, [path, id]);
            return side === 0 ? BLOB_OLD : BLOB_NEW;
        };
        const before = cell(0, r.o), after = cell(1, r.n);
        if (before === undefined || after === undefined) return undefined;
        log.parts.push({ col: r.k, before, after });
    }
    return logs;
}
