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

export const headOf = (d: Driver): number => Number(getMeta(d, 'head'));
export const setHead = (d: Driver, v: number): void => setMeta(d, 'head', String(v));

/** 현재 위치 위에 새 버전을 만든다. 현재 위치는 옮기지 않는다. */
// WHY: 버전의 시각은 여기서만 정한다. 버전의 행을 만드는 때가 그 버전의 변경이 모두 끝난 때다. 일을 시작할 때의 시각을
//      받아서 적으면, 오래 걸린 쓰기나 취소의 버전이 커밋되자마자 압축의 `olderThan` 보다 오래된 것이 된다.
export function newVersion(d: Driver, kind: VersionKind, label: string | null): number {
    return Number(d.run(`INSERT INTO _h_versions (parent, at, kind, label) VALUES (?, ?, ?, ${APP_TEXT})`, [headOf(d), Date.now(), kind, appText(d, label)]).lastInsertRowid);
}

/** 다음에 만들 버전의 번호. 쓰기 잠금을 잡은 동안에만 맞다. */
// WHY: `_h_versions.id` 는 AUTOINCREMENT 여서 다음 번호가 `sqlite_sequence` 에 적힌 값의 다음이다. 지운 번호를 다시 쓰지 않는다.
// WHY: `main.` 을 붙인다. 연결에 AUTOINCREMENT 를 쓰는 TEMP 테이블이 있으면 `temp.sqlite_sequence` 가 생기고,
//      스키마 이름이 없는 `sqlite_sequence` 는 그쪽을 가리킨다.
export const nextVersion = (d: Driver): number =>
    Number((d.get(`SELECT coalesce(max(seq), 0) + 1 AS v FROM main.sqlite_sequence WHERE name = '_h_versions'`) as { v: number }).v);

/**
 * 버전 v 가 새 가지로 남게 되었을 때 부른다. 부모의 다시 실행 표시를 지워서, 다시 실행이 가장 최근 자식인 v 로 가게 한다.
 */
export function clearRedo(d: Driver, v: number): void {
    d.run('UPDATE _h_versions SET redo = NULL WHERE id = (SELECT parent FROM _h_versions WHERE id = ?) AND redo IS NOT NULL', [v]);
}

/** 없는 버전이면 undefined. */
export function parentOf(d: Driver, v: number): number | undefined {
    const row = d.get('SELECT parent FROM _h_versions WHERE id = ?', [v]) as { parent: number } | undefined;
    return row && Number(row.parent);
}

/** 마지막 마이그레이션 버전. 없으면 0. 이보다 앞으로는 이동하지도 압축하지도 않는다. */
export const floorOf = (d: Driver): number => Number(getMeta(d, 'floor') ?? 0);

/** 버전 번호가 없는 기록이 있는지. */
export const unversioned = (d: Driver): boolean => d.get('SELECT 1 AS x FROM _h_log WHERE version IS NULL') !== undefined;

/**
 * 라이브러리 밖에서 한 쓰기를 현재 위치 위의 버전 하나로 묶는다.
 * 트리거는 파일에 있어서 다른 프로그램의 쓰기도 기록하지만, 그때는 열린 버전이 없어서 version 이 NULL 로 남는다.
 */
export function absorbExternal(d: Driver): void {
    if (unversioned(d)) seal(d, 'external', null);
}

/** 버전 번호가 없는 기록을 현재 위치 위의 새 버전으로 묶고, 현재 위치를 그 버전으로 옮긴다. */
export function seal(d: Driver, kind: VersionKind, label: string | null): number {
    const v = newVersion(d, kind, label);
    d.run('UPDATE _h_log SET version = ? WHERE version IS NULL', [v]);
    clearRedo(d, v);
    setHead(d, v);
    return v;
}

/**
 * `head` 에서 `target` 으로 가는 길. 거꾸로 적용할 버전(가까운 것부터)과 정방향으로 적용할 버전(오래된 것부터)이다.
 * @throws {HistoryError} `target` 이 없거나 마지막 마이그레이션보다 앞일 때
 */
export function route(d: Driver, head: number, target: number): { up: number[]; down: number[] } {
    const up: number[] = [], down: number[] = [];
    let a = head, b = target;
    // 자식의 id 는 항상 부모보다 크다. 큰 쪽을 부모로 올리다 보면 가장 가까운 공통 조상에서 만난다.
    while (a !== b) {
        if (a > b) {
            up.push(a);
            a = parentOf(d, a)!;
        }
        else {
            const parent = parentOf(d, b);
            if (parent === undefined) throw new HistoryError(`버전 ${target} 이 없다.`);
            down.push(b);
            b = parent;
        }
    }
    // 현재 위치는 항상 마지막 마이그레이션의 후손이다. 공통 조상이 그보다 앞이면 목표는 마이그레이션 이전에 있다.
    if (a < floorOf(d)) throw new HistoryError(`버전 ${target} 은 마지막 마이그레이션보다 앞이라서 갈 수 없다.`);
    return { up, down: down.reverse() };
}
