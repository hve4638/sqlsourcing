// 버전이 바꾼 내용을 읽고, 두 묶음의 기록이 같은 곳을 바꿨는지 가린다.

import type { Change, Driver, Row } from './types';
import { ConflictError, HistoryError } from './types';
import { INT } from './sql';
import { tableInfo } from './schema';
import { floorOf, headOf, parentOf, route } from './versions';

const OPS = { i: 'insert', u: 'update', d: 'delete' } as const;

/**
 * 버전 하나의 기록을 행마다 풀어서 돌려준다.
 * @param pending 참이면 아직 버전 번호가 없는 기록(지금 `transaction` 이 쓴 것)을 읽는다.
 */
export function changesOf(d: Driver, scope: string, version: number, pending: boolean): Change[] {
    if (!pending) {
        if (version === 0) return [];
        if (parentOf(d, scope, version) === undefined) throw new HistoryError(`버전 ${version} 이 없다.`);
        // WHY: 기록에는 기본 키 열의 이름이 없고 값만 순서대로 있다. 이름은 지금의 스키마에서 읽는데, 마이그레이션이 기본 키를
        //      바꿨으면 그 앞의 기록과 맞지 않는다.
        if (version < floorOf(d, scope)) throw new HistoryError(`버전 ${version} 은 마지막 마이그레이션보다 앞이라서 내용을 읽을 수 없다.`);
    }
    const inVersion = pending ? 'l.version IS NULL AND l.pending_scope = ?' : `l.version = ${INT}`;
    const params = pending ? [scope] : [version];
    // WHY: 값을 JSON 글로 읽어서 JS 에서 풀지 않는다. SQL 값으로 꺼내야 드라이버가 테이블의 값과 같은 방식으로 돌려준다.
    //      BLOB, 실수, JSON 을 거치지 못하는 글은 기록에 표시(객체)만 있고 값은 `_h_blobs` 에 있다.
    const cellValue = (n: 0 | 1) => `CASE WHEN json_type(j.value, '$[${n}]') = 'object'
        THEN (SELECT b.value FROM _h_blobs b WHERE b.log = l.id AND b.col = j.key AND b.side = ${n}) ELSE json_extract(j.value, '$[${n}]') END`;
    const cells = d.all(`SELECT l.id, l.tbl, l.op, j.key AS col, ${cellValue(0)} AS o, ${cellValue(1)} AS n
        FROM _h_log l, json_each(l.changes) j WHERE ${inVersion} ORDER BY l.id, j.id`, params) as unknown as
        { id: number; tbl: string; op: 'i' | 'u' | 'd'; col: string; o: unknown; n: unknown }[];
    // 기본 키의 원소는 값 그대로이거나, BLOB 이면 `{"$b":hex}`, JSON 을 거치지 못하는 글이면 `{"$t":hex}` 다.
    const keys = d.all(`SELECT l.id, CASE WHEN k.type <> 'object' THEN k.atom
            WHEN json_type(k.value, '$."$t"') IS NOT NULL THEN CAST(unhex(json_extract(k.value, '$."$t"')) AS TEXT)
            ELSE unhex(json_extract(k.value, '$."$b"')) END AS v
        FROM _h_log l, json_each(l.pk) k WHERE ${inVersion} ORDER BY l.id, k.id`, params) as unknown as { id: number; v: unknown }[];
    const keyOf = new Map<number, unknown[]>();
    for (const k of keys) {
        const id = Number(k.id), list = keyOf.get(id);
        if (list) list.push(k.v);
        else keyOf.set(id, [k.v]);
    }
    // WHY: 객체에 `row[열] = 값` 으로 넣지 않는다. 열 이름이 `__proto__` 면 그 대입은 속성을 만들지 않는다.
    type Draft = { id: number; tbl: string; op: 'i' | 'u' | 'd'; before: [string, unknown][]; after: [string, unknown][] };
    const drafts: Draft[] = [];
    for (const c of cells) {
        const id = Number(c.id);
        let cur = drafts[drafts.length - 1];
        if (!cur || cur.id !== id) drafts.push(cur = { id, tbl: c.tbl, op: c.op, before: [], after: [] });
        if (c.op !== 'i') cur.before.push([c.col, c.o]);
        if (c.op !== 'd') cur.after.push([c.col, c.n]);
    }
    const pks = new Map<string, string[]>();
    return drafts.map((c): Change => {
        let pk = pks.get(c.tbl);
        if (!pk) pks.set(c.tbl, pk = tableInfo(d, c.tbl).pk);
        const values = keyOf.get(c.id) ?? [];
        return {
            table: c.tbl,
            op: OPS[c.op],
            key: row(pk.map((name, i) => [name, values[i]])),
            before: row(c.before),
            after: row(c.after),
        };
    });
}

const row = (entries: [string, unknown][]): Row => Object.fromEntries(entries);

/**
 * `mine` 조건에 맞는 기록과 `versions` 의 기록이 같은 곳을 바꿨으면, 그 버전과 테이블을 돌려준다.
 * 같은 곳의 뜻은 `WriteOptions.base` 의 설명에 있다.
 * @param mine `_h_log` 의 행을 고르는 조건. `?` 자리의 값은 `params` 로 넘긴다.
 */
export function clash(d: Driver, mine: string, params: readonly unknown[], versions: number[]): { version: number; tbl: string } | undefined {
    if (versions.length === 0) return undefined;
    const theirs = `version IN (SELECT value FROM json_each(?))`, list = JSON.stringify(versions);
    const asClash = (row: unknown): { version: number; tbl: string } | undefined => {
        const r = row as { version: number; tbl: string } | undefined;
        return r && { version: Number(r.version), tbl: r.tbl };
    };
    // WHY: 기록은 행을 기본 키 값으로 가리킨다. 기본 키 값을 바꾼 수정이 끼면 같은 행이 두 기록에서 다른 키로 적히고,
    //      다른 행이 같은 키로 적힐 수도 있다. 행을 버전마다 따라가는 대신, 그런 수정이 있는 테이블은 통째로 겹친 것으로 본다.
    //      틀리게 통과시키는 일은 없고, 거부가 늘 뿐이다.
    const tables = (d.all(`SELECT DISTINCT tbl FROM _h_log WHERE ${mine} AND changes <> '{}'`, params) as { tbl: string }[]).map((t) => t.tbl);
    for (const tbl of tables) {
        const rekeys = `tbl = ? AND op = 'u' AND EXISTS (SELECT 1 FROM json_each(changes) j WHERE j.key IN (SELECT value FROM json_each(?)))`;
        const pk = JSON.stringify(tableInfo(d, tbl).pk);
        const moved = asClash(d.get(`SELECT version, tbl FROM _h_log WHERE ${theirs} AND ${rekeys} LIMIT 1`, [list, tbl, pk]));
        if (moved) return moved;
        if (d.get(`SELECT 1 AS x FROM _h_log WHERE ${mine} AND ${rekeys} LIMIT 1`, [...params, tbl, pk])) {
            const any = asClash(d.get(`SELECT version, tbl FROM _h_log WHERE ${theirs} AND tbl = ? AND changes <> '{}' LIMIT 1`, [list, tbl]));
            if (any) return any;
        }
    }
    // WHY: 내 기록을 먼저 모아 둔다(MATERIALIZED). SQLite 가 그 결과에 색인을 만들어서, 버전들의 기록을 한 번 훑으며 찾는다.
    //      두 수정의 열이 겹치는지는 열 이름으로 JSON 경로를 만들어서 본다. 열 이름에는 큰따옴표와 역슬래시가 없다(`inspect`).
    return asClash(d.get(`WITH mine AS MATERIALIZED (SELECT tbl, pk, op, changes FROM _h_log WHERE ${mine} AND changes <> '{}')
        SELECT r.version, r.tbl FROM _h_log r JOIN mine ON mine.tbl = r.tbl AND mine.pk = r.pk
        WHERE r.${theirs} AND r.changes <> '{}' AND (mine.op <> 'u' OR r.op <> 'u'
            OR EXISTS (SELECT 1 FROM json_each(mine.changes) c WHERE json_type(r.changes, '$."' || c.key || '"') IS NOT NULL))
        LIMIT 1`, [...params, list]));
}

/**
 * 버전 번호가 없는 기록(지금 `transaction` 이 쓴 것)이, `base` 와 현재 위치 사이의 버전과 같은 곳을 바꿨으면 던진다.
 */
export function checkBase(d: Driver, scope: string, base: number): void {
    const head = headOf(d, scope);
    if (base === head) return;
    let between: number[];
    try {
        const { up, down } = route(d, scope, head, base);
        between = [...up, ...down];
    }
    catch (err) {
        if (!(err instanceof HistoryError)) throw err;
        // 압축이 합친 버전의 번호도 여기로 온다. 그 번호가 가리키던 내용은 이제 어느 버전에도 없다.
        throw new ConflictError(`${err.message} 근거로 삼은 버전(base)을 쓸 수 없으므로 내용을 다시 읽어야 한다.`, null, null);
    }
    const hit = clash(d, 'version IS NULL AND pending_scope = ?', [scope], between);
    if (hit) throw new ConflictError(`버전 ${hit.version} 이 테이블 ${hit.tbl} 의 같은 곳을 바꿨다. 버전 ${base} 에서 읽은 내용으로 쓴 것이므로 다시 읽어야 한다.`, hit.version, hit.tbl);
}
