// 되돌리기, 다시 실행, 가지 이동. 현재 위치에서 공통 조상까지 기록을 거꾸로 적용하고 목표까지 정방향으로 적용한다.

import type { Driver } from './types';
import { ConflictError, HistoryError } from './types';
import { atomic, discarded, fold, ident, INT, keepRowid, mainTrigger, table, text, withoutForeignKeys } from './sql';
import { columns, renewTriggers, tableInfo, type TableInfo } from './schema';
import { absorbExternal, checkScope, floorOf, headOf, parentOf, pendingBoundary, redoOf, route, seal, setHead, setRedo, unversioned } from './versions';
import { clash } from './changes';

interface Log {
    id: number;
    tbl: string;
    op: 'i' | 'u' | 'd';
    /** 바뀐 열의 이름. */
    cols: string[];
}

interface Step {
    target: number;
    /** 목표 버전에서 다시 실행하면 이 버전으로 가게 표시한다. */
    redo?: number;
}

export function goto(d: Driver, scope: string, target: number): void {
    moveAtomically(d, scope, () => ({ target }));
}

export function undo(d: Driver, scope: string): boolean {
    // 떠나온 버전을 부모에 적어 둔다. 다시 실행이 그 가지로 돌아온다.
    return moveAtomically(d, scope, (head) => (head === floorOf(d, scope) ? undefined : { target: parentOf(d, scope, head)!, redo: head }));
}

export function redo(d: Driver, scope: string): boolean {
    return moveAtomically(d, scope, (head) => {
        const next = redoOf(d, scope, head);
        return next === undefined ? undefined : { target: next };
    });
}

/** 이동이 테이블 하나에 한 일. 외래 키를 다시 검사할지 정하는 데 쓴다. 열 이름은 `fold` 로 맞춘 표기다. */
interface Touched { name: string; inserted: boolean; deleted: boolean; updated: boolean; cols: Set<string> }
/** `fold` 로 맞춘 테이블 이름으로 찾는다. */
type Moved = Map<string, Touched>;

/**
 * 이동한 테이블과 기록하지 않는 테이블 사이의 외래 키가 어긋났으면 던진다.
 * `apart` 는 버전 하나만 취소한 경우다. 기록하는 테이블끼리의 외래 키도 검사하고, 어긋났으면 `ConflictError` 를 던진다.
 */
// WHY: 이동은 외래 키 동작을 끄고 적용한다. 같은 고정 네임스페이스에서는 한 버전의 상태로 함께 돌아가므로 제약이 지켜진다.
//      기록하지 않는 테이블은 그대로 남는다. 그 테이블의 행이 가리키는 행을 이동이 지우면 가리킬 곳이 없는 행이 남는다.
// WHY: `foreign_key_check` 는 자식 테이블을 처음부터 끝까지 읽는다(100만 행에 40ms 쯤). 그래서 제약이 어긋날 수 있는
//      변경이 있었던 관계만 검사한다. 부모 쪽은 행을 지웠거나 가리켜지는 열을 고친 경우이고, 자식 쪽은 행을 넣었거나
//      가리키는 열을 고친 경우다.
// WHY: 생성 열은 기록에 없다. 다른 열을 고치면 값이 바뀌므로, 외래 키에 든 생성 열은 그 테이블의 어떤 수정으로도 바뀐 것으로 본다.
// WHY: 취소는 버전 하나의 변경만 거꾸로 적용한다. 뒤의 버전이 넣은 자식 행이 그 버전이 넣은 부모 행을 가리키고 있으면,
//      기록하는 테이블끼리도 제약이 어긋난다. 두 행은 서로 다른 행이어서 같은 곳을 바꿨는지 보는 검사에는 걸리지 않는다.
function checkForeignKeys(d: Driver, moved: Moved, apart = false): void {
    const tables = d.all('SELECT tbl, scope, scope_col FROM _h_tables') as { tbl: string; scope: string; scope_col: string | null }[];
    const tracked = new Set(tables.map(t => fold(t.tbl)));
    const fixed = new Map(tables.filter(t => t.scope_col === null).map(t => [fold(t.tbl), t.scope]));
    // WHY: `FROM pragma_foreign_key_list(...)` 로 한 번에 읽지 않는다. 앱에 그 이름의 테이블이 있으면 SQLite 가 그 테이블을
    //      먼저 찾아서 실패한다. PRAGMA 문장을 테이블마다 실행한다. 외래 키는 정의에 REFERENCES 가 있어야만 선언할 수 있으므로
    //      그 낱말이 있는 테이블만 본다.
    const children = d.all(`SELECT name FROM main.sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%'`) as { name: string }[];
    // ref 가 NULL 이면 부모의 기본 키를 가리킨다.
    const links = children.flatMap(({ name }) => (d.all(`PRAGMA main.foreign_key_list(${ident(name)})`) as { table: string; from: string; to: string | null }[])
        .map((f) => ({ child: name, parent: f.table, col: f.from, ref: f.to })));
    const suspects = new Set<string>();
    const changed = (t: Touched, col: string): boolean => {
        const c = fold(col);
        return t.cols.has(c) || (t.updated && !tableInfo(d, t.name).cols.some((plain) => fold(plain) === c));
    };
    const indirect = replayTargets(d, moved, tracked);
    for (const { child, parent, col, ref } of links) {
        const c = fold(child), p = fold(parent);
        // 등록한 트리거가 고쳤을 수 있는 테이블은 무엇이 바뀌었는지 모른다. 그 테이블이 든 관계는 모두 검사한다.
        if (indirect.has(c) || indirect.has(p)) suspects.add(child);
        // 같은 고정 네임스페이스만 항상 함께 이동한다. 열로 나뉜 테이블은 일부 행만 움직인다.
        else if (!apart && fixed.has(c) && fixed.get(c) === fixed.get(p)) continue;
        else {
            // moved 에는 기록하는 테이블만 있다.
            const tc = moved.get(c), tp = moved.get(p);
            if (tc && (tc.inserted || changed(tc, col))) suspects.add(child);
            else if (tp && (tp.deleted || (ref === null ? tableInfo(d, tp.name).pk : [ref]).some((r) => changed(tp, r)))) suspects.add(child);
        }
    }
    for (const child of suspects) {
        if (d.all(`PRAGMA main.foreign_key_check(${ident(child)})`).length === 0) continue;
        if (apart) throw new ConflictError(`이 버전을 취소하면 테이블 ${child} 에 외래 키 제약을 어기는 행이 남는다. 뒤의 버전이 이 버전의 행에 기대고 있다.`, null, child);
        throw new HistoryError(`이동하면 테이블 ${child} 에 외래 키 제약을 어기는 행이 남는다. 함께 이동하지 않는 행과의 관계를 확인해야 한다.`);
    }
}

/** SQL 을 낱말로 나눈다. 따옴표로 감싼 이름과 글은 따옴표를 벗겨서 `quoted` 로 표시하고, 주석은 건너뛴다. */
function* words(sql: string): Generator<{ text: string; quoted: boolean }> {
    const close: Record<string, string> = { '"': '"', "'": "'", '`': '`', '[': ']' };
    for (let i = 0; i < sql.length;) {
        const c = sql[i]!;
        if (/\s/.test(c)) i++;
        else if (sql.startsWith('--', i)) i = (sql.indexOf('\n', i) + 1) || sql.length;
        else if (sql.startsWith('/*', i)) i = (sql.indexOf('*/', i + 2) + 2) || sql.length;
        else if (close[c]) {
            const end = close[c];
            let text = '';
            for (i++; i < sql.length; i++) {
                if (sql[i] !== end) text += sql[i];
                // 닫는 따옴표를 두 번 적으면 그 문자 하나다. 대괄호에는 이 규칙이 없다.
                else if (c !== '[' && sql[i + 1] === end) text += sql[i++];
                else break;
            }
            i++;
            yield { text, quoted: true };
        }
        else {
            const word = /^[A-Za-z0-9_$\u0080-\uFFFF]+/.exec(sql.slice(i, i + 256))?.[0] ?? c;
            i += word.length;
            yield { text: word, quoted: false };
        }
    }
}

/** 트리거의 정의가 대상 테이블 앞에 적은 스키마 이름(`ON 스키마.테이블`). 적지 않았으면 undefined 다. */
// WHY: 정의에서 `ON` 을 글로 찾으면 틀린다. 열 이름이 `"begin"` 이거나 주석이나 글 안에 ON 이 있을 수 있다.
//      ON 은 예약어여서, 따옴표 없이 처음 나오는 ON 이 대상 테이블 앞의 ON 이다.
function targetSchema(sql: string): string | undefined {
    let seen = 0, schema = '';
    for (const w of words(sql)) {
        if (seen === 0) { if (!w.quoted && w.text.toUpperCase() === 'ON') seen = 1; }
        else if (seen === 1) { schema = w.text; seen = 2; }
        else return !w.quoted && w.text === '.' ? fold(schema) : undefined;
    }
    return undefined;
}

/**
 * 이동 중에 실행된 등록한 트리거가 고쳤을 수 있는, 기록하지 않는 테이블과 뷰의 이름(`fold` 로 맞춘 표기).
 */
// WHY: 등록한 트리거는 이동 중에도 실행되어서 검색 색인 같은 기록하지 않는 테이블을 고친다. 그 변경은 기록에 없다.
//      SQLite 는 트리거가 어느 테이블을 고쳤는지 알려 주지 않는다. 그래서 트리거의 정의에 이름이 나오는 테이블을 모두 넣고,
//      그 테이블에 걸린 트리거의 정의도 같은 방법으로 따라간다. 실제보다 넓게 잡힐 수는 있어도 빠지지는 않는다.
function replayTargets(d: Driver, moved: Moved, tracked: Set<string>): Set<string> {
    const targets = new Set<string>();
    type Item = { type: string; name: string; tbl_name: string; sql: string; temp: number };
    const replayed = (d.all(`SELECT type, name, tbl_name, sql, 0 AS temp FROM main.sqlite_master
        WHERE type = 'trigger' AND name IN (SELECT name FROM _h_replay_triggers)`) as unknown as Item[]).filter((t) => moved.has(fold(t.tbl_name)));
    if (replayed.length === 0) return targets;
    // 기록하지 않는 테이블에 건 TEMP 트리거는 이동 중에도 그대로 실행된다. 변경이 TEMP 테이블을 거쳐서 파일의 테이블로 갈 수도 있다.
    const kinds = `type IN ('table', 'view', 'trigger')`;
    const schema = d.all(`SELECT type, name, tbl_name, sql, 0 AS temp FROM main.sqlite_master WHERE ${kinds}
        UNION ALL SELECT type, name, tbl_name, sql, 1 FROM temp.sqlite_master WHERE ${kinds}`) as unknown as Item[];
    // TEMP 테이블은 기록하는 테이블과 이름이 같아도 다른 테이블이므로 뺄 수 없다.
    const names = schema.filter((o) => o.type !== 'trigger' && (Number(o.temp) === 1 || !tracked.has(fold(o.name)))).map((o) => fold(o.name));
    const triggers = schema.filter((o) => o.type === 'trigger');
    // 이름에 따옴표가 들어 있으면 정의에는 그 따옴표가 두 번 적혀 있다. 한 번으로 줄인 글에서도 찾는다.
    const text = (t: Item): string => {
        const sql = fold(t.sql);
        return `${sql}\n${sql.replace(/""|]]|``/g, (q) => q[0]!)}`;
    };
    let pending = replayed.map(text);
    while (pending.length > 0) {
        const found = names.filter((n) => !targets.has(n) && pending.some((sql) => sql.includes(n)));
        for (const n of found) targets.add(n);
        pending = triggers.filter((t) => found.includes(fold(t.tbl_name))).map(text);
    }
    return targets;
}

function moveAtomically(d: Driver, scope: string, decide: (head: number) => Step | undefined): boolean {
    // WHY: 외래 키 연쇄 삭제와 연쇄 수정도 기록에 이미 들어 있다. 켜 둔 채로 적용하면 같은 변경이 두 번 일어난다.
    return keepRowid(d, () => withoutForeignKeys(d, (wasOn) => atomic(d, () => move(d, scope, wasOn, decide))));
}

/**
 * 현재 위치를 옮기지 않고 `target` 의 내용을 `fn` 에 보여 준다. 트랜잭션 안에서 이동하고, `fn` 이 끝나면 되돌린다.
 */
// WHY: 과거의 내용을 따로 만들어 두지 않는다. 이동의 코드를 그대로 쓰고 커밋만 하지 않으면, 다른 연결에는 아무것도 보이지 않는다.
//      그 대신 `fn` 이 도는 동안 쓰기 잠금을 잡는다.
export function view<T>(d: Driver, scope: string, target: number, fn: () => T): T {
    // 읽기만 하므로 외래 키는 검사하지 않는다.
    return keepRowid(d, () => withoutForeignKeys(d, () => discarded(d, () => {
        // WHY: 묶이지 않은 외부 쓰기도 되돌려야 해서 버전 하나로 묶는다. 이 버전은 `fn` 이 끝나면 함께 되돌려져서 없다.
        //      남겨 두면 `fn` 안의 `versions` 에 보이고, 그 번호가 나중에 내용이 다른 버전에 다시 쓰인다. 그래서 이동한 뒤에 지운다.
        const temp = unversioned(d, scope) ? seal(d, scope, 'external', null) : undefined;
        if (target === temp) throw new HistoryError(`버전 ${target} 이 없다.`);
        move(d, scope, false, () => ({ target }));
        if (temp !== undefined) d.run('DELETE FROM _h_versions WHERE id = ?', [temp]);
        return fn();
    })));
}

/**
 * 버전 하나의 변경을 거꾸로 적용해서 새 버전으로 기록한다.
 * @returns 새 버전
 */
export function revert(d: Driver, scope: string, version: number, label: string | null): number {
    return keepRowid(d, () => withoutForeignKeys(d, (wasOn) => atomic(d, () => {
        absorbExternal(d, scope);
        const head = headOf(d, scope);
        const boundary = pendingBoundary(d);
        const row = d.get('SELECT merged FROM _h_versions WHERE id = ? AND scope = ?', [version, scope]) as { merged: number } | undefined;
        if (!row) throw new HistoryError(`버전 ${version} 이 없다.`);
        // WHY: 압축은 버전의 번호를 남긴 채로 앞의 버전들을 그 버전에 합친다. 앱이 쓰기 하나로 기억해 둔 번호가 다른 쓰기까지
        //      담게 된다. 앱이 `versions` 로 먼저 확인해도 그 사이에 다른 연결이 압축할 수 있어서, 쓰기 잠금을 잡은 여기서 본다.
        if (Number(row.merged) === 1) throw new HistoryError(`버전 ${version} 은 압축이 여러 버전을 합친 것이라서 취소할 수 없다.`);
        // 마이그레이션 버전은 모두 바닥 이하다.
        if (version <= floorOf(d, scope)) throw new HistoryError(`버전 ${version} 은 마이그레이션이거나 그보다 앞이라서 취소할 수 없다.`);
        const later: number[] = [];
        for (let v = head; v !== version; v = parentOf(d, scope, v)!) {
            if (v < version) throw new HistoryError(`버전 ${version} 은 지금 내용에 들어 있지 않아서 취소할 수 없다. 다른 가지에 있거나 이미 되돌렸다.`);
            later.push(v);
        }
        const hit = clash(d, `version = ${INT}`, [version], later);
        if (hit) throw new ConflictError(`버전 ${hit.version} 이 테이블 ${hit.tbl} 의 같은 곳을 바꿔서 버전 ${version} 을 취소할 수 없다.`, hit.version, hit.tbl);
        // 기록은 켜 둔다. 거꾸로 적용한 변경이 새 버전의 기록이 된다.
        withoutUserTriggers(d, () => {
            const moved: Moved | undefined = wasOn ? new Map() : undefined;
            applyVersion(d, tableCache(d), moved, version, false);
            if (moved) checkForeignKeys(d, moved, true);
        });
        // WHY: 제약에 `ON CONFLICT REPLACE` 가 붙은 테이블에서는 거꾸로 적용한 문장이 오류 없이 다른 행을 지운다. 그 버전이
        //      slug 를 바꿨고 뒤의 버전이 예전 slug 로 새 행을 넣었으면, slug 를 되돌리는 수정이 그 새 행을 지운다. 두 행은
        //      키가 달라서 같은 곳을 바꿨는지 보는 검사에 걸리지 않는다. 지워진 행은 기록에 남으므로, 새 기록의 추가와 삭제가
        //      그 버전의 삭제와 추가를 정확히 상쇄하는지 테이블마다 센다.
        checkScope(d, scope, boundary);
        const extra = d.get(`SELECT tbl FROM _h_log WHERE ((version IS NULL AND pending_scope = ?) OR version = ${INT}) AND changes <> '{}'
            GROUP BY tbl HAVING sum(CASE op WHEN 'i' THEN 1 WHEN 'd' THEN -1 ELSE 0 END) <> 0 LIMIT 1`, [scope, version]) as { tbl: string } | undefined;
        if (extra) throw new ConflictError(`버전 ${version} 을 취소하면 테이블 ${extra.tbl} 의 다른 행이 지워진다. 뒤의 버전이 넣은 행과 UNIQUE 값이 겹치고, 그 제약이 겹친 행을 지우게 되어 있다.`, null, extra.tbl);
        // 합치지 않은 버전에는 기록이 있고, 겹침 검사를 지났으면 거꾸로 적용한 문장이 모두 값을 바꾼다.
        return seal(d, scope, 'normal', label);
    })));
}

/**
 * 기록하는 테이블에 걸린 사용자 트리거를 뗀 채로 `fn` 을 실행하고, 끝나면 같은 정의로 다시 만든다. 열린 트랜잭션 안에서 부른다.
 * 등록한 트리거(`replayTrigger`)는 떼지 않아서 `fn` 안에서도 실행된다.
 */
function withoutUserTriggers(d: Driver, fn: () => void): void {
    // tbl_name 은 트리거를 만든 문장의 표기 그대로다(ON DOCS 면 DOCS). 그래서 대소문자를 가리지 않고 비교한다.
    // WHY: 기록하는 테이블에 걸린 사용자 트리거가 한 일은 이미 기록에 있다. 다시 실행되면 효과가 겹친다.
    //      SQLite 에는 트리거를 잠시 끄는 설정이 없어서 떼었다가 같은 정의로 다시 만든다.
    //      이 DDL 도 트랜잭션에 들어 있어서, 도중에 죽으면 트리거까지 원래대로 돌아간다.
    // TEMP 트리거는 temp.sqlite_master 에 따로 있다. 연결에만 속하지만 기록하는 테이블에 걸려 있으면 똑같이 실행된다.
    // WHY: 등록한 트리거의 목록은 파일의 트리거를 가리킨다. TEMP 트리거는 이름 공간이 달라서 등록한 트리거와 이름이 같을 수 있다.
    //      TEMP 쪽에도 목록을 적용하면 이름만 같은 TEMP 트리거가 이동 중에 실행된다.
    const userTriggers = (schema: 'main' | 'temp') => d.all(`SELECT name, tbl_name, sql FROM ${schema}.sqlite_master WHERE type = 'trigger'
        AND tbl_name COLLATE NOCASE IN (SELECT tbl FROM _h_tables) AND substr(name, 1, 3) <> '_h_'
        ${schema === 'main' ? 'AND name NOT IN (SELECT name FROM _h_replay_triggers)' : ''}`) as { name: string; tbl_name: string; sql: string }[];
    const detached = userTriggers('main');
    let detachedTemp = userTriggers('temp');
    if (detachedTemp.length > 0) {
        // WHY: temp.sqlite_master 의 tbl_name 에는 스키마가 없다. TEMP 트리거는 다른 스키마의 테이블에도 걸 수 있어서,
        //      기록하는 테이블과 이름만 같은 TEMP 테이블이나 붙인 DB 의 테이블에 건 것일 수 있다. 그런 트리거는 이동과
        //      상관이 없으므로 떼면 안 된다. 정의에 스키마를 적었으면 그것이 main 일 때만 뗀다. 적지 않은 이름은 SQLite 가
        //      TEMP 테이블을 먼저 가리키므로, 같은 이름의 TEMP 테이블이나 뷰가 없을 때만 파일의 테이블에 건 것으로 본다.
        const shadows = new Set((d.all(`SELECT name FROM temp.sqlite_master WHERE type IN ('table', 'view')`) as { name: string }[]).map((t) => fold(t.name)));
        detachedTemp = detachedTemp.filter((t) => {
            const schema = targetSchema(t.sql);
            return schema === undefined ? !shadows.has(fold(t.tbl_name)) : schema === 'main';
        });
    }
    for (const t of detached) d.exec(`DROP TRIGGER main.${ident(t.name)}`);
    for (const t of detachedTemp) d.exec(`DROP TRIGGER temp.${ident(t.name)}`);
    fn();
    for (const t of detached) d.exec(mainTrigger(t.sql));
    // WHY: SQLite 는 TEMP 트리거의 정의를 TEMP 와 스키마 이름을 뺀 `CREATE TRIGGER 이름 ...` 으로 저장한다.
    //      그대로 실행하면 파일에 남는 트리거가 된다.
    for (const t of detachedTemp) d.exec(t.sql.replace(/^CREATE TRIGGER /, 'CREATE TEMP TRIGGER '));
    // WHY: SQLite 는 같은 사건에 걸린 트리거를 나중에 만든 것부터 실행한다(3.50 ~ 3.54 에서 확인했고, 문서가 보장하는 순서는 아니다).
    //      사용자 트리거를 다시 만들면 기록 트리거보다 먼저 실행된다. 그러면 사용자 트리거가 한 쓰기의 기록이
    //      그 쓰기를 일으킨 행의 기록보다 앞에 쌓여서, 다음 되돌리기가 행을 찾지 못한다.
    //      그래서 기록 트리거도 다시 만들어서 가장 나중에 만든 트리거로 둔다.
    renewTriggers(d, detached.map((t) => t.tbl_name));
}

/** 열린 트랜잭션 안에서 현재 위치를 옮긴다. `checks` 가 참이면 끝에 외래 키를 검사한다. */
function move(d: Driver, scope: string, checks: boolean, decide: (head: number) => Step | undefined): boolean {
    absorbExternal(d, scope);
    const head = headOf(d, scope);
    const step = decide(head);
    if (!step) return false;
    const { up, down } = route(d, scope, head, step.target);
    if (step.redo !== undefined) setRedo(d, scope, step.target, step.redo);
    if (up.length === 0 && down.length === 0) return true;
    withoutUserTriggers(d, () => {
        d.run('UPDATE _h_state SET recording = 0, replaying = ?', [scope]);
        const info = tableCache(d);
        // 외래 키 검사가 꺼진 연결에서는 이동이 한 일을 모으지 않는다.
        const moved: Moved | undefined = checks ? new Map() : undefined;
        for (const v of up) applyVersion(d, info, moved, v, false);
        for (const v of down) applyVersion(d, info, moved, v, true);
        if (moved) checkForeignKeys(d, moved);
        d.run('UPDATE _h_state SET recording = 1, replaying = NULL');
    });
    setHead(d, scope, step.target);
    return true;
}

/** 이동이 쓰는 테이블 정보. `policy` 는 충돌 처리를 따로 정한 제약(`ON CONFLICT ...`)이 있을 수 있다는 뜻이다. */
type Table = TableInfo & { policy: boolean };
type Info = (tbl: string) => Table;

/** 테이블 정보를 한 번씩만 읽는 조회. */
function tableCache(d: Driver): Info {
    const tables = new Map<string, Table>();
    return (tbl) => {
        let t = tables.get(tbl);
        if (!t) {
            // WHY: 제약의 충돌 처리(`ON CONFLICT ...`)는 정의에 CONFLICT 라는 낱말이 있어야만 선언할 수 있다. 낱말이 다른 뜻으로
            //      쓰인 테이블도 걸리지만, 그런 테이블은 수정을 삭제와 추가로 적용할 뿐이고 결과는 같다.
            const sql = (d.get(`SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?`, [tbl]) as { sql: string } | undefined)?.sql ?? '';
            tables.set(tbl, t = { ...tableInfo(d, tbl), policy: /\bCONFLICT\b/i.test(sql) });
        }
        return t;
    };
}

/** 버전 하나의 기록을 테이블에 적용한다. `moved` 를 넘기면 테이블마다 한 일을 거기에 모은다. */
function applyVersion(d: Driver, info: Info, moved: Moved | undefined, v: number, forward: boolean): void {
    const merged = Number((d.get('SELECT merged FROM _h_versions WHERE id = ?', [v]) as { merged: number }).merged) === 1;
    // 변경이 없는 줄은 압축이 버전의 등급을 남기려고 넣은 것이다.
    // WHY: 기록의 값은 JS 로 읽지 않고 열 이름만 읽는다. 값에 UTF-8 이 아닌 바이트가 있으면 드라이버가 글을 바꿔서 돌려준다.
    //      bun:sqlite 는 빈 글을 돌려줘서 JSON 으로 읽을 수 없다.
    const logs = (d.all(`SELECT id, tbl, op, (SELECT json_group_array(key) FROM json_each(changes)) AS cols FROM _h_log
        WHERE version = ${INT} AND changes <> '{}' ORDER BY id ${!merged && !forward ? 'DESC' : ''}`, [v]) as unknown as (Omit<Log, 'cols'> & { cols: string })[])
        .map((l): Log => ({ ...l, id: Number(l.id), cols: JSON.parse(l.cols) }));
    if (moved) for (const l of logs) {
        const key = fold(l.tbl), op = forward ? l.op : INVERSE[l.op];
        let t = moved.get(key);
        if (!t) moved.set(key, t = { name: l.tbl, inserted: false, deleted: false, updated: false, cols: new Set() });
        if (op === 'i') t.inserted = true;
        else if (op === 'd') t.deleted = true;
        else {
            t.updated = true;
            for (const c of l.cols) t.cols.add(fold(c));
        }
    }
    if (merged) applyMerged(d, info, logs, forward);
    else for (const l of logs) applyLog(d, info, l, forward);
}

const INVERSE = { i: 'd', d: 'i', u: 'u' } as const;

/**
 * 기록의 열 값을 꺼내는 SQL 식. side 0 은 이전 값, 1 은 새 값이다. 기록은 `_h_log _h_l` 로 읽는다.
 */
// WHY: _h_log 의 별칭을 l 처럼 짧게 쓰면 이름이 l 인 사용자 테이블을 가린다. 그러면 "l"."id" 가 기록의 id 로 읽혀서
//      행을 찾지 못한다. `_h_` 로 시작하는 이름은 라이브러리만 쓰므로 겹치지 않는다.
// WHY: 값을 JS 로 꺼냈다가 다시 넣지 않는다. JS 숫자를 거치면 1.0 이 1 이 되고 큰 정수가 깨진다.
function value(c: string, side: number): string {
    const path = text(`$."${c}"[${side}]`);
    return `CASE WHEN json_type(_h_l.changes, ${path}) = 'object'
        THEN (SELECT b.value FROM _h_blobs b WHERE b.log = _h_l.id AND b.col = ${text(c)} AND b.side = ${side})
        ELSE json_extract(_h_l.changes, ${path}) END`;
}

/** 기록이 가리키는 행의 기본 키 값을 꺼내는 SQL 식들. 기록의 pk 는 바뀌기 전 키라서, 수정을 거꾸로 적용할 때는 바뀐 뒤 키를 쓴다. */
function keys(pk: string[], l: Log, forward: boolean): string[] {
    // `$b` 는 BLOB 키, `$t` 는 JSON 을 거치지 못해서 hex 로 적은 글 키다(UTF-16 DB).
    const key = (i: number) => `CASE WHEN json_type(_h_l.pk, '$[${i}]."$t"') IS NOT NULL THEN CAST(unhex(json_extract(_h_l.pk, '$[${i}]."$t"')) AS TEXT)
        WHEN json_type(_h_l.pk, '$[${i}]') = 'object' THEN unhex(json_extract(_h_l.pk, '$[${i}]."$b"')) ELSE json_extract(_h_l.pk, '$[${i}]') END`;
    return pk.map((c, i) => (!forward && l.op === 'u' && l.cols.includes(c) ? value(c, 1) : key(i)));
}

/** 기록이 가리키는 행을 찾는 조건. `?` 자리가 둘이고, 둘 다 기록의 id 를 묶는다. */
// WHY: 열의 정렬 규칙과 기본 키 색인의 정렬 규칙은 다를 수 있다. `slug TEXT COLLATE NOCASE` 에 `PRIMARY KEY (slug COLLATE BINARY)` 면
//      Report 와 report 가 서로 다른 행인데, 열의 규칙으로 비교하면 둘 다 맞는다. 기록의 키는 저장된 값 그대로이므로
//      BINARY 로도 비교해서 한 행만 고른다. 열의 규칙으로 하는 비교도 남긴다. 둘 중 색인의 규칙과 같은 쪽이 색인을 쓴다.
// WHY: 키를 하위 질의에서 먼저 구해서 묶음으로 비교한다. `DELETE ... WHERE EXISTS (SELECT 1 FROM _h_log WHERE 테이블.키 = ...)` 는
//      테이블의 행마다 하위 질의를 실행해서, 100만 행 테이블에서 추가 한 번을 되돌리는 데 260ms 가 걸렸다.
function rowMatchBySubquery(t: string, pk: string[], l: Log, forward: boolean): string {
    const rows = `IN (SELECT ${keys(pk, l, forward).join(', ')} FROM _h_log _h_l WHERE _h_l.id = ${INT})`;
    return `(${pk.map((c) => `${t}.${ident(c)}`).join(', ')}) ${rows} AND (${pk.map((c) => `${t}.${ident(c)} COLLATE BINARY`).join(', ')}) ${rows}`;
}

/** 기본 키 열이 이 수 이하면 `_h_log _h_l` 과 엮은 문장에서 열마다 직접 비교한다. */
const DIRECT_KEYS = 4;

/**
 * `_h_log _h_l` 과 엮은 문장에서 기록이 가리키는 행을 찾는 조건.
 * @returns 조건과, 그 조건의 `?` 자리에 묶을 기록 id 의 수
 */
// WHY: 열마다 `테이블.키 = 기록의 키` 로 비교하면 키 열이 적을 때 가장 빠르다(정수 키 하나면 rowid 로 바로 찾는다).
//      키 열이 많으면 조건의 수만큼 SQLite 가 실행 계획을 세우는 시간이 급하게 는다. 수정 한 번을 되돌리는 데 키 열 8개에서
//      1ms, 16개에서 12ms, 128개에서 580ms, 499개에서 36초가 걸렸고, 497개부터는 식의 깊이 한도(1000)에도 걸렸다.
//      하위 질의로 찾으면 16개에서 1.5ms, 128개에서 15ms, 499개에서 110ms 다. 키 열 하나에서는 0.05ms 쯤 느려서 나눠 쓴다.
function rowMatchInJoin(t: string, pk: string[], l: Log, forward: boolean): [string, number] {
    if (pk.length > DIRECT_KEYS) return [rowMatchBySubquery(t, pk, l, forward), 2];
    const k = keys(pk, l, forward);
    return [pk.map((c, i) => `${t}.${ident(c)} = ${k[i]} AND ${t}.${ident(c)} COLLATE BINARY = ${k[i]}`).join(' AND '), 0];
}

/** `n` 개의 `?` 자리에 묶을 기록 id 들. */
const ids = (l: Log, n: number): number[] => Array<number>(n).fill(l.id);

/** 기록이 가리키는 행을 지운다. */
function remove(d: Driver, t: string, pk: string[], l: Log, forward: boolean): void {
    d.run(`DELETE FROM ${t} WHERE ${rowMatchBySubquery(t, pk, l, forward)}`, ids(l, 2));
}

/** 방금 문장이 정확히 한 행을 바꿨는지 본다. 아니면 기록과 테이블이 어긋난 것이다. */
function assertOneRowChanged(d: Driver, l: Log): void {
    // WHY: run() 이 돌려주는 값 대신 changes() 를 읽는다. 드라이버마다 트리거가 바꾼 행을 세는지가 다르고,
    //      이동 중에도 실행하는 사용자 트리거가 있으면 그 차이가 드러난다.
    const n = Number((d.get('SELECT changes() AS n') as { n: number }).n);
    if (n !== 1) throw new HistoryError(`기록 ${l.id}(${l.tbl}) 을 적용하니 ${n} 행이 바뀌었다. 기록과 테이블이 어긋나 있다.`);
}

/** 기록 하나를 테이블에 적용한다. */
function applyLog(d: Driver, info: Info, l: Log, forward: boolean): void {
    const cols = l.cols;
    const op = forward ? l.op : INVERSE[l.op];
    const side = forward ? 1 : 0;
    const t = table(l.tbl);
    if (op === 'i') {
        d.run(`INSERT INTO ${t} (${cols.map(ident).join(', ')}) SELECT ${cols.map((c) => value(c, side)).join(', ')} FROM _h_log _h_l WHERE _h_l.id = ${INT}`, [l.id]);
    }
    else {
        const { pk, cols: all } = info(l.tbl);
        if (op === 'd') remove(d, t, pk, l, forward);
        // WHY: 문장에 OR ABORT 를 붙이지 않는다. 붙이면 그 문장이 실행하는 트리거 안의 `INSERT OR REPLACE` 까지 ABORT 로 바뀌어서,
        //      검색 테이블을 REPLACE 로 맞추는 등록한 트리거가 실패한다.
        // WHY: SQLite 는 `UPDATE ... FROM` 을 행을 가리키는 열(rowid 하나, WITHOUT ROWID 면 기본 키 열 전부)과 고칠 열을 함께 읽는
        //      조회로 바꿔서 실행한다. 그 조회의 열이 열 한도(기본 2000)를 넘으면 "too many columns in result set" 으로 실패한다.
        //      2000열 테이블의 모든 열을 고친 수정(2001개), 키 열 1999개에 고칠 열이 2개인 수정이 그랬다. 두 수의 합이 테이블의
        //      열 수 이하일 때만 이 문장을 쓴다. 테이블의 열 수는 한도를 넘을 수 없으므로 한도가 다른 빌드에서도 맞다.
        else if (pk.length <= DIRECT_KEYS && pk.length + cols.length <= all.length) {
            d.run(`UPDATE ${t} SET ${cols.map((c) => `${ident(c)} = ${value(c, side)}`).join(', ')} FROM _h_log _h_l WHERE _h_l.id = ${INT} AND ${rowMatchInJoin(t, pk, l, forward)[0]}`, [l.id]);
        }
        // 값을 열마다 하위 질의로 읽으면 그 조회가 생기지 않는다.
        else {
            d.run(`UPDATE ${t} SET ${cols.map((c) => `${ident(c)} = (SELECT ${value(c, side)} FROM _h_log _h_l WHERE _h_l.id = ${INT})`).join(', ')}
                WHERE ${rowMatchBySubquery(t, pk, l, forward)}`, ids(l, cols.length + 2));
        }
    }
    assertOneRowChanged(d, l);
}

/**
 * 문장이 실패한 이유가, 테이블 `tbl` 안에서 다른 행과 UNIQUE 값이나 기본 키가 겹친 것인지.
 * 등록한 트리거가 고치는 다른 테이블에서 겹친 것은 해당하지 않는다.
 */
// WHY: 드라이버마다 오류의 형태가 달라서 SQLite 의 오류 글로 가려낸다. 글은 `UNIQUE constraint failed: 테이블.열, 테이블.열` 이고,
//      식으로 만든 색인이면 `UNIQUE constraint failed: index '색인'` 이다. 기본 키가 겹친 경우에도 글은 같다.
function overlaps(d: Driver, err: unknown, tbl: string): boolean {
    if (err instanceof HistoryError || !(err instanceof Error)) return false;
    const at = err.message.indexOf('UNIQUE constraint failed: ');
    if (at < 0) return false;
    const where = err.message.slice(at + 'UNIQUE constraint failed: '.length);
    if (where.startsWith(`index '`)) {
        // WHY: 오류 글에서 색인 이름을 꺼내지 않는다. 이름의 작은따옴표는 글에 두 번 적혀 있고, 이름에 줄바꿈이 있을 수도 있다.
        //      이 테이블의 색인마다 SQLite 가 만드는 글을 만들어서 비교한다.
        const indexes = d.all(`SELECT name FROM main.sqlite_master WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE`, [tbl]) as { name: string }[];
        if (indexes.some((i) => where === `index '${i.name.replaceAll("'", "''")}'`)) return true;
        // WHY: 맞는 색인이 없으면 아래의 열 목록 비교로 이어 간다. 테이블 이름이 `index '` 로 시작하면 `테이블.열` 글도 그렇게 시작한다.
    }
    // WHY: 열 이름에 쉼표와 공백이 들어 있을 수 있어서(`"Family, given"`) 글을 `, ` 로 나눌 수 없다.
    //      이 테이블의 열 이름으로 앞에서부터 맞춰 본다. 생성 열도 색인에 들 수 있어서 숨은 열까지 읽는다.
    const cols = columns(d, tbl).map((c) => c.name).concat('rowid');
    const listed = (rest: string): boolean => cols.some((c) => {
        const item = `${tbl}.${c}`;
        return rest === item || (rest.startsWith(`${item}, `) && listed(rest.slice(item.length + 2)));
    });
    return listed(where);
}

/**
 * 합친 버전을 적용한다.
 */
// WHY: 합친 버전의 기록은 행마다 처음과 끝만 남는다. 순서대로 적용하면 두 행이 UNIQUE 값이나 기본 키를
//      맞바꾼 경우에 중간 상태가 제약을 어긴다. 그래서 지우기, 고치기, 넣기의 세 단계로 나눈다.
//      고칠 행은 먼저 제자리에서 고쳐 본다. 이동 중에도 실행하는 사용자 트리거가 수정을 수정으로 봐야 하기 때문이다.
//      제약에 걸려서 제자리에서 못 고친 행만 임시 테이블로 빼냈다가 다시 넣는다. 그런 행은 트리거가 삭제와 추가로 본다.
function applyMerged(d: Driver, info: Info, logs: Log[], forward: boolean): void {
    const opOf = (l: Log) => (forward ? l.op : INVERSE[l.op]);
    for (const l of logs) if (opOf(l) === 'd') applyLog(d, info, l, forward);

    // WHY: 제약에 충돌 처리를 따로 정한 테이블은 제자리에서 고쳐 볼 수 없다. 중간 상태가 겹쳤을 때 REPLACE 는 다른 행을
    //      오류 없이 지우고, IGNORE 는 수정을 오류 없이 건너뛰고, ROLLBACK 은 이동의 트랜잭션을 끝낸다. 문장에 OR ABORT 를
    //      붙이면 막을 수 있지만, 그러면 등록한 트리거 안의 `INSERT OR REPLACE` 까지 ABORT 로 바뀐다.
    //      그런 테이블의 수정은 처음부터 임시 테이블 경로로 보낸다.
    const direct: Log[] = [];
    let updates: Log[] = [];
    for (const l of logs) if (l.op === 'u') (info(l.tbl).policy ? direct : updates).push(l);
    // 한 번은 기록 순서로, 한 번은 거꾸로 시도한다. 값을 한 칸씩 민 수정(n 을 n + 1 로)은 한쪽 순서에서만 걸리지 않는다.
    for (let pass = 0; pass < 2 && updates.length > 0; pass++) {
        const stuck: Log[] = [];
        for (const l of updates) {
            // WHY: 실패한 문장이 한 일이 모두 되돌아가는 것은 아니다. 등록한 트리거가 `RAISE(FAIL)` 을 쓰면 그 앞에 바뀐 행은
            //      바뀐 채로 남는다. 그 상태에서 다시 시도하면 트리거의 조건이 달라져서 오류 없이 지나간다. 그래서 시도마다
            //      저장점을 두고, 실패하면 저장점으로 되돌린다.
            d.exec('SAVEPOINT _h_try');
            try { applyLog(d, info, l, forward); }
            catch (err) {
                // WHY: 트리거가 `RAISE(ROLLBACK)` 으로 거부했으면 트랜잭션이 이미 끝나서 저장점도 없다. 저장점으로 되돌리는
                //      문장이 던지는 오류가 원래 오류를 가리지 않게 한다.
                try { d.exec('ROLLBACK TO _h_try; RELEASE _h_try'); }
                catch { throw err; }
                // WHY: 이 테이블 안에서 다른 행과 겹친 것만 미룬다. 등록한 트리거가 고치는 테이블에서 겹친 것은 합치지 않은
                //      버전에서도 실패하는 진짜 충돌이다. 미루면 삭제와 추가로 다시 적용되면서 그 테이블의 다른 행을 덮을 수 있다.
                if (!overlaps(d, err, l.tbl)) throw err;
                stuck.push(l);
                continue;
            }
            d.exec('RELEASE _h_try');
        }
        updates = stuck.reverse();
    }
    updates = [...direct, ...updates];
    const holds = new Map<string, string>();
    for (const l of updates) {
        const { pk, cols } = info(l.tbl);
        const t = table(l.tbl);
        let hold = holds.get(l.tbl);
        if (!hold) {
            hold = `temp.${ident(`_h_hold_${l.tbl}`)}`;
            d.exec(`DROP TABLE IF EXISTS ${hold}; CREATE TABLE ${hold} AS SELECT ${cols.map(ident).join(', ')} FROM ${t} WHERE 0`);
            holds.set(l.tbl, hold);
        }
        const [cond, n] = rowMatchInJoin(t, pk, l, forward);
        // WHY: 보관할 때 바뀐 값을 바로 넣는다. 보관한 행을 기록과 잇는 열을 따로 두면 열이 하나 늘어서, 열이 SQLite 의
        //      한도(기본 2000 개)만큼 있는 테이블에서 실패한다. 그 열과 이름이 같은 사용자 열과도 섞인다.
        d.run(`INSERT INTO ${hold} SELECT ${cols.map((c) => (l.cols.includes(c) ? value(c, forward ? 1 : 0) : `${t}.${ident(c)}`)).join(', ')} FROM ${t}, _h_log _h_l WHERE _h_l.id = ${INT} AND ${cond}`, ids(l, 1 + n));
        assertOneRowChanged(d, l);
        remove(d, t, pk, l, forward);
        assertOneRowChanged(d, l);
    }
    for (const [tbl, hold] of holds) {
        const list = info(tbl).cols.map(ident).join(', ');
        d.run(`INSERT INTO ${table(tbl)} (${list}) SELECT ${list} FROM ${hold}`);
        d.exec(`DROP TABLE ${hold}`);
    }

    for (const l of logs) if (opOf(l) === 'i') applyLog(d, info, l, forward);
}
