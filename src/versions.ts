// 버전 트리와 현재 위치.

import type { Driver, VersionKind } from './types';
import { HistoryError } from './types';
import { APP_TEXT, appText } from './sql';

export function getMeta(d: Driver, key: string): string | undefined {
    return (d.get('SELECT value FROM _h_meta WHERE key = ?', [key]) as { value: string } | undefined)?.value;
}

export function setMeta(d: Driver, key: string, value: string | null): void {
    if (value === null) d.run('DELETE FROM _h_meta WHERE key = ?', [key]);
    else d.run('INSERT INTO _h_meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
}

export const headOf = (d: Driver, scope: string): number =>
    Number(d.get('SELECT head FROM _h_scopes WHERE scope = ?', [scope])?.['head'] ?? 0);

export function setHead(d: Driver, scope: string, v: number): void {
    d.run('INSERT INTO _h_scopes(scope, head) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET head = excluded.head', [scope, v]);
}

/** 아직 한 번도 쓰지 않은 이력은 현재 스키마의 0에서 시작한다. */
export const floorOf = (d: Driver, scope: string): number =>
    Number(d.get('SELECT floor FROM _h_scopes WHERE scope = ?', [scope])?.['floor'] ?? 0);

/** 스키마는 파일 전체에 한 번 적용하고 각 이력의 현재 위치 위에 이동 경계를 둔다. */
export function advanceFloors(d: Driver): void {
    for (const { scope, head } of d.all('SELECT scope, head FROM _h_scopes ORDER BY scope') as { scope: string; head: number }[]) {
        const v = newVersion(d, scope, Number(head), 'migration', null);
        d.run('UPDATE _h_scopes SET head = ?, floor = ?, root_redo = NULL WHERE scope = ?', [v, v, scope]);
    }
}

/** 현재 위치 위에 새 버전을 만든다. 현재 위치는 옮기지 않는다. */
// WHY: 버전의 시각은 여기서만 정한다. 버전의 행을 만드는 때가 그 버전의 변경이 모두 끝난 때다. 일을 시작할 때의 시각을
//      받아서 적으면, 오래 걸린 쓰기나 취소의 버전이 커밋되자마자 압축의 `olderThan` 보다 오래된 것이 된다.
function newVersion(d: Driver, scope: string, parent: number, kind: VersionKind, label: string | null): number {
    return Number(d.run(`INSERT INTO _h_versions (scope, parent, at, kind, label) VALUES (?, ?, ?, ?, ${APP_TEXT})`, [scope, parent, Date.now(), kind, appText(d, label)]).lastInsertRowid);
}

/** 다음에 만들 버전의 번호. 쓰기 잠금을 잡은 동안에만 맞다. */
// WHY: `_h_versions.id` 는 AUTOINCREMENT 여서 다음 번호가 `sqlite_sequence` 에 적힌 값의 다음이다. 지운 번호를 다시 쓰지 않는다.
// WHY: `main.` 을 붙인다. 연결에 AUTOINCREMENT 를 쓰는 TEMP 테이블이 있으면 `temp.sqlite_sequence` 가 생기고,
//      스키마 이름이 없는 `sqlite_sequence` 는 그쪽을 가리킨다.
export const nextVersion = (d: Driver): number =>
    Number((d.get(`SELECT coalesce(max(seq), 0) + 1 AS v FROM main.sqlite_sequence WHERE name = '_h_versions'`) as { v: number }).v);

// WHY: 0은 여러 이력이 쓰는 시작점이고 _h_versions 에 행이 없다. 그 자리의 다시 실행 표시는 이력마다 따로 둔다.
export function setRedo(d: Driver, scope: string, parent: number, child: number | null): void {
    if (parent === 0) d.run('UPDATE _h_scopes SET root_redo = ? WHERE scope = ?', [child, scope]);
    else d.run('UPDATE _h_versions SET redo = ? WHERE id = ?', [child, parent]);
}

/** 선택한 자식이 없으면 같은 이력에서 가장 최근에 만든 자식으로 간다. */
export function redoOf(d: Driver, scope: string, parent: number): number | undefined {
    const chosen = parent === 0
        ? d.get('SELECT root_redo AS v FROM _h_scopes WHERE scope = ?', [scope])
        : d.get('SELECT redo AS v FROM _h_versions WHERE id = ?', [parent]);
    const next = d.get(`SELECT coalesce(
        (SELECT id FROM _h_versions WHERE id = ? AND parent = ? AND scope = ?),
        (SELECT max(id) FROM _h_versions WHERE parent = ? AND scope = ?)) AS v`,
        [chosen?.['v'] ?? null, parent, scope, parent, scope])!['v'];
    return next == null ? undefined : Number(next);
}

/** 다른 이력의 버전도 없는 버전으로 취급한다. */
export function parentOf(d: Driver, scope: string, v: number): number | undefined {
    const row = d.get('SELECT parent FROM _h_versions WHERE id = ? AND scope = ?', [v, scope]);
    return row && Number(row['parent']);
}

export const unversioned = (d: Driver, scope: string): boolean =>
    d.get('SELECT 1 AS x FROM _h_log WHERE version IS NULL AND pending_scope = ?', [scope]) !== undefined;

/** 이 이력의 밖의 쓰기만 묶는다. 다른 이력의 현재 위치는 바꾸지 않는다. */
export function absorbExternal(d: Driver, scope: string): void {
    if (unversioned(d, scope)) seal(d, scope, 'external', null);
}

export function absorbAll(d: Driver): void {
    const pending = d.all('SELECT DISTINCT pending_scope AS scope FROM _h_log WHERE version IS NULL') as { scope: string }[];
    for (const { scope } of pending) seal(d, scope, 'external', null);
}

// WHY: 다른 이력에 번호가 없는 밖의 쓰기가 남을 수 있다. 쓰기 잠금을 잡은 뒤 새로 생긴 기록만 검사한다.
export function pendingBoundary(d: Driver): number {
    return Number(d.get('SELECT coalesce(max(id), 0) AS id FROM _h_log WHERE version IS NULL')!['id']);
}

export function checkScope(d: Driver, scope: string, boundary: number): void {
    if (d.get('SELECT 1 AS x FROM _h_log WHERE version IS NULL AND id > ? AND pending_scope <> ?', [boundary, scope])) {
        throw new HistoryError('다른 네임스페이스의 행을 바꿀 수 없다.');
    }
}

/** 소속은 버전이 확정될 때부터 _h_versions 에만 둔다. */
export function seal(d: Driver, scope: string, kind: VersionKind, label: string | null): number {
    const parent = headOf(d, scope);
    const v = newVersion(d, scope, parent, kind, label);
    d.run("UPDATE _h_log SET version = ?, pending_scope = '' WHERE version IS NULL AND pending_scope = ?", [v, scope]);
    setHead(d, scope, v);
    setRedo(d, scope, parent, null);
    return v;
}

/**
 * `head` 에서 `target` 으로 가는 길. 거꾸로 적용할 버전(가까운 것부터)과 정방향으로 적용할 버전(오래된 것부터)이다.
 * @throws {HistoryError} `target` 이 없거나 마지막 마이그레이션보다 앞일 때
 */
export function route(d: Driver, scope: string, head: number, target: number): { up: number[]; down: number[] } {
    const up: number[] = [], down: number[] = [];
    let a = head, b = target;
    // 자식의 id 는 항상 부모보다 크다. 큰 쪽을 부모로 올리다 보면 가장 가까운 공통 조상에서 만난다.
    while (a !== b) {
        if (a > b) {
            up.push(a);
            a = parentOf(d, scope, a)!;
        }
        else {
            const parent = parentOf(d, scope, b);
            if (parent === undefined) throw new HistoryError(`버전 ${target} 이 없다.`);
            down.push(b);
            b = parent;
        }
    }
    // 현재 위치는 항상 마지막 마이그레이션의 후손이다. 공통 조상이 그보다 앞이면 목표는 마이그레이션 이전에 있다.
    if (a < floorOf(d, scope)) throw new HistoryError(`버전 ${target} 은 마지막 마이그레이션보다 앞이라서 갈 수 없다.`);
    return { up, down: down.reverse() };
}
