// 라이브러리 테이블과 기록 트리거.

import type { Driver, Grade, Grades, ScopeRule } from './types';
import { HistoryError } from './types';
import { rowScope, scopeKey } from './scope';
import { atomic, encodingOf, fold, ident, mainTrigger, table, text } from './sql';

/** `_h_` 테이블 구조의 버전. 구조를 바꾸면 올린다. */
// 형식 2: 압축이 버전의 등급을 남기려고 변경이 없는 기록 줄(`changes` 가 `{}`)을 쓴다. 테이블 구조는 형식 1 과 같다.
// 형식 3: 기본 이력을 보존하고 이름별 현재 위치와 마이그레이션 경계를 둔다.
const FORMAT = 3;

const GRADE: Record<Grade, number> = { weak: 0, keep: 2 };
const GRADE_NONE = 1;

/** 저장된 기록 형식의 번호. `_h_` 테이블이 없으면 undefined 다. 이 판보다 새 형식이면 던진다. */
function formatOf(d: Driver): number | undefined {
    if (!d.get(`SELECT 1 AS x FROM main.sqlite_master WHERE type = 'table' AND name = '_h_meta'`)) return undefined;
    const format = Number((d.get(`SELECT value FROM _h_meta WHERE key = 'format'`) as { value: string }).value);
    if (format > FORMAT) throw new HistoryError(`이 DB 의 기록 형식(${format})은 이 라이브러리(${FORMAT})보다 새것이다.`);
    return format;
}

/** `_h_` 테이블을 만든다. 예전 형식의 파일이면 형식 번호를 올린다. 할 일이 있을 때만 쓰기 트랜잭션을 연다. */
// WHY: 할 일이 없으면 쓰기 잠금을 잡지 않는다. 열 때마다 잡으면, 다른 연결이 쓰는 동안에는 읽기만 하려는 새 연결도
//      SQLITE_BUSY 로 열리지 않는다. WAL 에서 읽기는 쓰기를 기다리지 않는다.
export function install(d: Driver): void {
    if (formatOf(d) === FORMAT) return;
    atomic(d, () => create(d));
}

function create(d: Driver): void {
    // 잠금을 잡기 전에 읽은 뒤로 다른 연결이 먼저 설치했을 수 있어서 다시 읽는다.
    const format = formatOf(d);
    if (format === FORMAT) return;
    if (format === undefined) {
        createTables(d);
    }
    if (!columns(d, '_h_versions').some(c => c.name === 'scope')) addScopes(d);
    if (format !== undefined) d.run(`UPDATE _h_meta SET value = ? WHERE key = 'format'`, [String(FORMAT)]);
}

/** 초기 테이블 구조. 새 파일과 예전 파일에 같은 순서로 형식 변경을 적용한다. */
function createTables(d: Driver): void {
    // WHY: _h_log.id 가 AUTOINCREMENT 인 이유. 압축은 기록을 지우고 새로 넣는데, _h_blobs 가 기록을 id 로 가리킨다.
    //      지운 id 를 다시 쓰면 새 기록이 예전 기록의 BLOB 을 자기 것으로 잘못 읽는다.
    d.exec(`
        CREATE TABLE _h_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        INSERT INTO _h_meta VALUES ('format', '${FORMAT}'), ('head', '0'), ('schema', '0');
        CREATE TABLE _h_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER, recording INTEGER NOT NULL);
        INSERT INTO _h_state VALUES (1, NULL, 1);
        CREATE TABLE _h_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER NOT NULL, at INTEGER NOT NULL,
            kind TEXT NOT NULL, merged INTEGER NOT NULL DEFAULT 0, label TEXT, redo INTEGER);
        CREATE INDEX _h_versions_parent ON _h_versions (parent);
        CREATE TABLE _h_tables (tbl TEXT PRIMARY KEY, pk TEXT NOT NULL, cols TEXT NOT NULL, grades TEXT NOT NULL);
        CREATE TABLE _h_replay_triggers (name TEXT PRIMARY KEY);
        CREATE TABLE _h_log (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER, tbl TEXT NOT NULL, op TEXT NOT NULL,
            pk TEXT NOT NULL, grade INTEGER NOT NULL, changes TEXT NOT NULL);
        CREATE INDEX _h_log_version ON _h_log (version);
        CREATE TABLE _h_blobs (log INTEGER NOT NULL, col TEXT NOT NULL, side INTEGER NOT NULL, value BLOB NOT NULL,
            PRIMARY KEY (log, col, side)) WITHOUT ROWID;
        CREATE TABLE _h_savepoints (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL);
    `);
}

/** 이전 형식의 버전, 저장점, 아직 묶이지 않은 기록은 모두 기본 이력에 속한다. */
function addScopes(d: Driver): void {
    d.exec(`
        ALTER TABLE _h_tables ADD COLUMN scope TEXT NOT NULL DEFAULT '';
        ALTER TABLE _h_tables ADD COLUMN scope_col TEXT;
        ALTER TABLE _h_versions ADD COLUMN scope TEXT NOT NULL DEFAULT '';
        ALTER TABLE _h_savepoints ADD COLUMN scope TEXT NOT NULL DEFAULT '';
        ALTER TABLE _h_log ADD COLUMN pending_scope TEXT NOT NULL DEFAULT '';
        ALTER TABLE _h_state ADD COLUMN replaying TEXT;
        CREATE INDEX _h_versions_scope ON _h_versions(scope, id);
        CREATE INDEX _h_pending ON _h_log(pending_scope) WHERE version IS NULL;
        CREATE TABLE _h_scopes (scope TEXT PRIMARY KEY, head INTEGER NOT NULL, floor INTEGER NOT NULL DEFAULT 0,
            root_redo INTEGER) WITHOUT ROWID;
        INSERT INTO _h_scopes(scope, head, floor) SELECT '',
            (SELECT value FROM _h_meta WHERE key = 'head'), coalesce((SELECT value FROM _h_meta WHERE key = 'floor'), 0);
        DELETE FROM _h_meta WHERE key IN ('head', 'floor');
    `);
}

export interface TableInfo {
    pk: string[];
    cols: string[];
}

export function tableInfo(d: Driver, tbl: string): TableInfo {
    const r = d.get('SELECT pk, cols FROM _h_tables WHERE tbl = ?', [tbl]) as { pk: string; cols: string } | undefined;
    if (!r) throw new HistoryError(`기록에 나온 테이블 ${tbl} 을 지금은 기록하지 않는다.`);
    return { pk: JSON.parse(r.pk), cols: JSON.parse(r.cols) };
}

/**
 * 지금 스키마에서 테이블의 열과 기본 키를 읽는다. 기록할 수 없는 테이블이면 던진다.
 * `name` 은 스키마에 적힌 그대로의 테이블 이름이다.
 */
// WHY: SQLite 는 이름의 대소문자를 가리지 않는다. 앱이 넘긴 표기를 그대로 저장하면 같은 테이블이 두 이름으로 등록되거나,
//      다른 표기로 적힌 트리거와 이어지지 않는다. 그래서 스키마의 표기 하나로 맞춘다.
function inspect(d: Driver, tbl: string): TableInfo & { name: string } {
    // WHY: 트리거는 테이블과 이름 공간이 달라서 테이블과 같은 이름을 가질 수 있다. 종류를 가리지 않으면 트리거의 행이 먼저 읽힌다.
    const master = d.get(`SELECT name, type, sql FROM main.sqlite_master WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')`, [tbl]) as
        { name: string; type: string; sql: string } | undefined;
    if (!master) throw new HistoryError(`테이블 ${tbl} 이 없다.`);
    if (master.type !== 'table' || /^\s*CREATE\s+VIRTUAL/i.test(master.sql)) throw new HistoryError(`${tbl} 은 일반 테이블이 아니라서 기록할 수 없다.`);
    // hidden 이 0 이 아닌 열은 생성 열이다. 값이 다른 열에서 나오므로 기록하지 않는다.
    const rows = columns(d, master.name).filter((c) => Number(c.hidden) === 0);
    const pk = rows.filter((c) => c.pk > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => c.name);
    if (pk.length === 0) throw new HistoryError(`테이블 ${tbl} 에 기본 키가 없어서 기록할 수 없다.`);
    const cols = rows.map((c) => c.name);
    // 열 이름은 JSON 경로 `$."열"` 에 그대로 들어간다.
    const bad = cols.find((c) => /["\\]/.test(c));
    if (bad !== undefined) throw new HistoryError(`열 이름 ${bad} 에 큰따옴표나 역슬래시가 있어서 기록할 수 없다.`);
    return { name: master.name, pk, cols };
}

function scopeColumn(tbl: string, cols: string[], col: string): string {
    const actual = typeof col === 'string' && cols.find(c => fold(c) === fold(col));
    if (typeof actual !== 'string') throw new HistoryError(`테이블 ${tbl} 에 네임스페이스 열 ${col} 이 없다.`);
    return actual;
}

export function track(d: Driver, tbl: string, grades: Grades, rule?: ScopeRule): void {
    const { name, cols } = inspect(d, tbl);
    for (const grade of Object.values(grades)) {
        if (!Object.hasOwn(GRADE, grade)) throw new HistoryError(`등급 ${String(grade)} 은 없다. weak 또는 keep 이다.`);
    }
    const scope = rule && 'name' in rule ? scopeKey(d, rule.name!) : '';
    const col = rule && 'column' in rule ? scopeColumn(name, cols, rule.column!) : null;
    d.run(`INSERT INTO _h_tables (tbl, pk, cols, grades, scope, scope_col) VALUES (?, '[]', '[]', ?, ?, ?)
        ON CONFLICT (tbl) DO UPDATE SET grades = excluded.grades, scope = excluded.scope, scope_col = excluded.scope_col`,
        [name, JSON.stringify(spelled(name, cols, grades)), scope, col]);
}

/** 파일(main)의 테이블 `tbl` 의 열. 생성 열 같은 숨은 열도 들어 있다(`hidden` 이 0 이 아니다). */
// WHY: `FROM pragma_table_xinfo(...)` 로 읽지 않는다. SQLite 는 그 자리에서 같은 이름의 테이블을 먼저 찾아서,
//      앱에 `pragma_table_xinfo` 라는 테이블이 있으면 "is not a function" 으로 실패한다. PRAGMA 문장은 테이블과 겹치지 않는다.
export function columns(d: Driver, tbl: string): { name: string; pk: number; hidden: number }[] {
    return d.all(`PRAGMA main.table_xinfo(${ident(tbl)})`) as { name: string; pk: number; hidden: number }[];
}

/**
 * 등급의 열 이름을 스키마에 적힌 표기로 맞춘다.
 * @throws {HistoryError} 등급을 준 열이 테이블에 없을 때
 */
// WHY: SQLite 는 열 이름의 대소문자를 가리지 않는다. `status` 에 준 등급은 열을 `STATUS` 로 바꿔 적어도 그 열의 등급이다.
//      이름을 그대로 비교하면 등급이 조용히 사라져서, 남아야 할 버전이 압축으로 합쳐진다.
function spelled(tbl: string, cols: string[], grades: Grades): Grades {
    // WHY: 객체에 `out[이름] = 등급` 으로 넣지 않는다. 열 이름이 `__proto__` 면 그 대입은 속성을 만들지 않고 사라진다.
    return Object.fromEntries(Object.entries(grades).map(([col, grade]) => {
        const actual = cols.find((c) => fold(c) === fold(col));
        if (actual === undefined) throw new HistoryError(`테이블 ${tbl} 에 등급을 준 열 ${col} 이 없다. 열을 지우거나 이름을 바꿨으면 같은 마이그레이션에서 track 을 다시 불러야 한다.`);
        return [actual, grade];
    }));
}

export function untrack(d: Driver, tbl: string): void {
    d.run('DELETE FROM _h_tables WHERE tbl = ? COLLATE NOCASE', [tbl]);
}

/** 기록 트리거를 모두 지운다. 사용자 트리거는 건드리지 않는다. */
export function dropTriggers(d: Driver): void {
    const names = d.all(`SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND substr(name, 1, 3) = '_h_'`) as { name: string }[];
    for (const { name } of names) d.exec(`DROP TRIGGER main.${ident(name)}`);
}

/** 테이블들의 기록 트리거를 같은 정의로 다시 만든다. 다시 만든 트리거는 그 테이블에서 가장 나중에 만든 트리거가 된다. */
export function renewTriggers(d: Driver, tables: string[]): void {
    for (const tbl of new Set(tables)) {
        const own = d.all(`SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE AND substr(name, 1, 3) = '_h_'`, [tbl]) as { name: string; sql: string }[];
        for (const t of own) d.exec(`DROP TRIGGER main.${ident(t.name)}`);
        for (const t of own) d.exec(mainTrigger(t.sql));
    }
}

/** 기록하는 테이블마다 지금 스키마에 맞는 트리거를 만든다. 없어진 테이블은 목록에서 뺀다. */
export function syncTriggers(d: Driver): void {
    dropTriggers(d);
    d.run(`DELETE FROM _h_tables WHERE tbl NOT IN (SELECT name FROM main.sqlite_master WHERE type = 'table')`);
    d.run(`DELETE FROM _h_replay_triggers WHERE name NOT IN (SELECT name FROM main.sqlite_master WHERE type = 'trigger')`);
    const tables = d.all('SELECT tbl, grades, scope, scope_col FROM _h_tables') as Registration[];
    // WHY: 이동과 압축은 기록의 JSON 을 `json_each` 로 읽는다. SQLite 는 `FROM json_each(...)` 에서 같은 이름의 테이블을 먼저
    //      찾아서, 그런 테이블이 있으면 "is not a function" 으로 실패한다. 쓰기는 되는데 되돌릴 수 없는 상태가 되므로 여기서 막는다.
    if (tables.length > 0 && d.get(`SELECT 1 AS x FROM main.sqlite_master WHERE name = 'json_each' COLLATE NOCASE AND type IN ('table', 'view')`)) {
        throw new HistoryError('이름이 json_each 인 테이블이나 뷰가 있으면 기록할 수 없다. 이동과 압축이 같은 이름의 SQLite 함수를 쓴다.');
    }
    for (const t of tables) {
        const info = inspect(d, t.tbl);
        // 마이그레이션이 열 이름의 표기를 바꿨을 수 있다. 등급을 준 열이 없어졌으면 여기서 던진다.
        const grades = spelled(t.tbl, info.cols, JSON.parse(t.grades) as Grades);
        d.run('UPDATE _h_tables SET pk = ?, cols = ?, grades = ? WHERE tbl = ?', [JSON.stringify(info.pk), JSON.stringify(info.cols), JSON.stringify(grades), t.tbl]);
        if (t.scope_col !== null) {
            const col = scopeColumn(t.tbl, info.cols, t.scope_col);
            if (d.get(`SELECT 1 AS x FROM ${table(t.tbl)} WHERE typeof(${ident(col)}) NOT IN ('text','integer') LIMIT 1`)) {
                throw new HistoryError(`${t.tbl}.${col} 에 글이나 정수가 아닌 네임스페이스가 있다.`);
            }
        }
        for (const [, sql] of triggers(t, info, grades, utf16(d))) d.exec(mainTrigger(sql));
    }
}

/**
 * 기록 트리거가 이 판의 라이브러리가 만드는 정의와 다르면 다시 만든다. 같으면 아무것도 쓰지 않는다.
 */
// WHY: 트리거는 DB 파일에 남는다. 트리거 정의를 고친 판으로 올려도, 예전 판이 만든 파일은 다음 마이그레이션까지
//      예전 트리거로 기록한다. 그래서 열 때마다 정의를 비교한다.
export function refreshTriggers(d: Driver): void {
    // 고칠 트리거가 없으면 쓰기 잠금을 잡지 않는다(`install` 의 WHY). 잡은 뒤에는 다시 비교한다.
    if (!staleTriggers(d)) return;
    atomic(d, () => {
        const want = staleTriggers(d);
        if (!want) return;
        dropTriggers(d);
        for (const sql of want.values()) d.exec(mainTrigger(sql));
    });
}

/** 기록 트리거가 이 판의 정의와 다르면, 있어야 할 트리거(이름 -> 만드는 문장)를 돌려준다. 같으면 undefined 다. */
function staleTriggers(d: Driver): Map<string, string> | undefined {
    const want = new Map<string, string>();
    const tables = d.all(`SELECT tbl, pk, cols, grades, scope, scope_col FROM _h_tables WHERE tbl IN (SELECT name FROM main.sqlite_master WHERE type = 'table')`) as
        (Registration & { pk: string; cols: string })[];
    const wide = utf16(d);
    for (const t of tables) {
        for (const [name, sql] of triggers(t, { pk: JSON.parse(t.pk), cols: JSON.parse(t.cols) }, JSON.parse(t.grades), wide)) want.set(name, sql);
    }
    const have = d.all(`SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND substr(name, 1, 3) = '_h_'`) as { name: string; sql: string }[];
    return have.length === want.size && have.every((t) => want.get(t.name) === t.sql) ? undefined : want;
}

/** DB 가 글을 UTF-16 으로 저장하면 바이트 순서를 돌려준다. UTF-8 이면 undefined 다. */
function utf16(d: Driver): 'le' | 'be' | undefined {
    const encoding = encodingOf(d);
    return encoding === 'utf-8' ? undefined : encoding === 'utf-16be' ? 'be' : 'le';
}

type Registration = { tbl: string; grades: string; scope: string; scope_col: string | null }

/**
 * 테이블 하나의 기록 트리거 세 개. [이름, 만드는 문장] 의 목록이다.
 * @param wide DB 가 글을 UTF-16 으로 저장하면 그 바이트 순서
 */
function triggers({ tbl, scope, scope_col }: Registration, { pk, cols }: TableInfo, grades: Grades, wide: 'le' | 'be' | undefined): [string, string][] {
    // WHY: grades[c] 로 바로 읽으면 열 이름이 constructor 나 toString 일 때 Object.prototype 의 속성이 읽힌다.
    //      예전 판이 저장한 등급은 열 이름의 대소문자가 스키마와 다를 수 있어서 `fold` 로 맞춰서 찾는다.
    const byName = new Map(Object.entries(grades).map(([c, g]) => [fold(c), GRADE[g]]));
    const grade = (c: string): number => byName.get(fold(c)) ?? GRADE_NONE;
    // 행 추가와 삭제는 모든 열을 바꾼 것으로 본다.
    const rowGrade = Math.max(...cols.map(grade));

    // WHY: 열이 많은 테이블에서는 문장 하나가 SQLite 의 한도를 넘는다. UNION ALL 은 500항, 함수 인자는 판에 따라 127개,
    //      식의 깊이는 1000 이 기본 한도다. 열 251개에서 UNION ALL 한도에 걸렸다. 그래서 열을 묶음으로 나눠서 만든다.
    const groups = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
    /** 항들을 OR 로 잇는다. 묶음마다 괄호로 싸서 식이 한쪽으로만 깊어지지 않게 한다. */
    const anyOf = (terms: string[]) => groups(terms, 50).map((g) => `(${g.join(' OR ')})`).join(' OR ');
    /** 'key, value' 쌍들로 JSON 객체를 만든다. 값이 NULL 인 키는 빠진다. */
    const jsonObject = (pairs: string[]) => groups(pairs, 50).reduce((acc, g) => `json_patch(${acc}, json_object(${g.join(', ')}))`, `'{}'`);
    // max() 는 인자가 하나면 집계 함수가 된다. 묶음마다 0 을 넣어서 인자를 둘 이상으로 둔다.
    const highestOf = (terms: string[]) => `max(0, ${groups(terms, 100).map((g) => `max(0, ${g.join(', ')})`).join(', ')})`;

    // WHY: JSON 함수는 BLOB 을 받으면 대부분 오류를 내고, JSONB 로 읽히는 BLOB(예: x'01')은 오류 없이 다른 값으로 바꾼다.
    //      실수는 JSON 에 15자리로만 적혀서 0.1 + 0.2 가 0.3 이 된다. quote() 로 20자리를 적어도 SQLite 3.50, 3.51 은
    //      지수가 큰 값을 글에서 같은 실수로 되읽지 못한다. 그래서 BLOB 과 실수는 표시만 남기고 값을 _h_blobs 에 그대로 둔다.
    // WHY: UTF-16 DB 에서는 JSON 에 적은 글이 UTF-8 을 거쳐서 UTF-16 으로 저장된다. SQLite 3.50, 3.51 은 그 변환에서
    //      U+FFFE, U+FFFF, 짝이 없는 대리 문자를 U+FFFD 나 다른 글자로 바꾼다. JSON 을 거쳐서 바이트가 달라지는 글은
    //      BLOB 처럼 따로 둔다. UTF-8 DB 에서는 변환이 없어서 이 검사를 넣지 않는다.
    // WHY: U+FFFE 와 U+FFFF 는 바이트로 직접 찾는다. SQLite 3.54 는 이 둘을 바꾸지 않아서 JSON 을 거친 바이트가 같다.
    //      그 판이 JSON 에 그대로 적은 값을 같은 파일을 연 3.50, 3.51 이 읽으면 바뀐다. 기본 키의 표현도 어느 판이
    //      적든 같아야 압축이 같은 행으로 본다. 짝이 없는 대리 문자는 세 판이 똑같이 바꿔서 비교로 가려낸다.
    //      바이트로 찾으면 두 글자의 경계에 걸친 경우도 걸리지만, 따로 두는 값이 늘 뿐이고 판마다 결과는 같다.
    const lossy = (v: string) => `(typeof(${v}) = 'text' AND (instr(CAST(${v} AS BLOB), x'FFFF') OR instr(CAST(${v} AS BLOB), x'${wide === 'be' ? 'FFFE' : 'FEFF'}')
        OR CAST(${v} AS BLOB) IS NOT CAST(json_extract(json_array(${v} || ''), '$[0]') AS BLOB)))`;
    /** 값 `v` 를 `_h_blobs` 에 따로 두어야 하는지 가리는 조건. */
    const keptApart = (v: string) => `typeof(${v}) IN ('blob', 'real')${wide ? ` OR ${lossy(v)}` : ''}`;
    // 기본 키의 BLOB 은 hex 로 적는다. 기본 키는 행을 찾는 데 쓰여서 값이 pk 안에 있어야 한다.
    // JSON 을 거치지 못하는 글도 hex 로 적고, BLOB 과 구별되게 `$t` 로 표시한다. hex 는 DB 의 인코딩 그대로의 바이트다.
    // WHY: json_object() 나 json_quote() 가 만든 글은 new.열 로 읽어도 "JSON 이다" 라는 표시(subtype)가 남아 있다.
    //      그대로 json_array() 에 넣으면 문자열이 아니라 JSON 값으로 들어가서, 글이 객체나 따옴표 없는 값으로 기록된다.
    //      빈 글을 이어 붙이면 표시가 사라진다. CAST(x AS TEXT) 로는 사라지지 않고, substr() 은 NUL 문자에서 글을 자른다.
    const plain = (v: string) => `WHEN typeof(${v}) = 'text' THEN ${v} || '' ELSE ${v} END`;
    // WHY: 함수 인자는 1000개까지다(예전 빌드는 127개). 기본 키 열이 그보다 많으면 `json_array` 한 번에 넘길 수 없다.
    //      100개씩 배열을 만들고, 대괄호를 떼어 쉼표로 이어서 한 배열로 만든다. 100개 이하면 `json_array` 한 번 그대로다.
    //      배열의 글에는 U+0000 이 그대로 들어가지 않아서(`\u0000` 으로 적힌다) substr 로 잘라도 된다.
    const encodedKey = (row: string) => {
        const element = (c: string) => {
            const v = `${row}.${ident(c)}`;
            const lossyText = wide ? `WHEN ${lossy(v)} THEN json_object('$t', hex(${v})) ` : '';
            return `CASE WHEN typeof(${v}) = 'blob' THEN json_object('$b', hex(${v})) ${lossyText}${plain(v)}`;
        };
        const parts = groups(pk, 100).map((g) => `json_array(${g.map(element).join(', ')})`);
        const inner = (a: string) => `substr(${a}, 2, length(${a}) - 2)`;
        return parts.length === 1 ? parts[0]! : `('[' || ${parts.map(inner).join(` || ',' || `)} || ']')`;
    };
    // WHY: 실수인 기본 키는 pk 에 정확히 적을 방법이 없다. 틀린 키로 기록하면 이동할 때 행을 찾지 못하거나 다른 행을 고친다.
    //      SQLite 는 INTEGER PRIMARY KEY 가 아닌 기본 키 열에 NULL 을 여러 행에 허용한다. 그런 행은 키로 가려낼 수 없다.
    //      그래서 두 경우 모두 쓰기를 거부한다.
    const badKey = (...rows: string[]) => `SELECT RAISE(ABORT, ${text(`_h_: 기본 키 값이 NULL 이거나 실수(REAL)인 행은 기록할 수 없다 (테이블 ${tbl})`)}) WHERE ${
        anyOf(rows.flatMap((row) => pk.map((c) => `typeof(${row}.${ident(c)}) IN ('null', 'real')`)))};`;
    /** 열 하나의 값을 `changes` 에 적는 식. 따로 두는 값이면 표시만 적는다. */
    const encodedCell = (row: string, c: string, side: number) => {
        const v = `${row}.${ident(c)}`;
        return `CASE WHEN ${keptApart(v)} THEN json_object('$b', ${side}) ${plain(v)}`;
    };
    // WHY: IS NOT 만 쓰면 정수 0 을 실수 0.0 으로 바꾼 수정을 놓친다. 두 값이 같다고 비교되기 때문이다.
    //      COLLATE BINARY 가 없으면 비교가 열의 정렬 규칙을 따른다. NOCASE 열에서 'draft' 를 'Draft' 로,
    //      RTRIM 열에서 'a' 를 'a ' 로 바꾼 수정을 같은 값으로 보고 놓친다.
    const differs = (c: string) => `(old.${ident(c)} COLLATE BINARY IS NOT new.${ident(c)} OR typeof(old.${ident(c)}) <> typeof(new.${ident(c)}))`;
    // WHY: 트리거 안에서는 VALUES 절의 column1 같은 이름을 쓸 수 없어서 UNION ALL 로 쓴다.
    //      _h_blobs 는 WITHOUT ROWID 라서 여기에 넣어도 last_insert_rowid() 는 방금 넣은 _h_log 행을 그대로 가리킨다.
    const insertBlobs = (rows: [string, number, string][]) => groups(rows, 200).map((g) => `INSERT INTO _h_blobs SELECT last_insert_rowid(), c, s, v FROM (${
        g.map(([c, side, value], i) => `SELECT ${text(c)}${i === 0 ? ' AS c' : ''}, ${side}${i === 0 ? ' AS s' : ''}, ${value}${i === 0 ? ' AS v' : ''}`).join(' UNION ALL ')
    }) WHERE ${keptApart('v')};`).join('\n            ');
    const key = (row: string) => scope_col === null ? text(scope) : rowScope(`${row}.${ident(scope_col)}`);
    const insertLogPrefix = (row: string) => `INSERT INTO _h_log (version, pending_scope, tbl, op, pk, grade, changes)
            VALUES ((SELECT version FROM _h_state), ${key(row)}, ${text(tbl)}`;
    const createTrigger = (op: string, event: string, body: string): [string, string] => {
        const name = `_h_${tbl}_${op}`;
        const update = op === 'u';
        const changed = update ? ` AND (${anyOf(cols.map(differs))})` : '';
        const immutable = update && scope_col !== null
            ? `SELECT RAISE(ABORT, '_h_: 네임스페이스 열을 바꿀 수 없다.') WHERE ${differs(scope_col)};` : '';
        // WHY: 이동 중 UNIQUE ON CONFLICT REPLACE 가 다른 소속의 행을 지울 수 있다.
        //      기록을 끈 동안에도 그 행의 DELETE 트리거는 이동 전체를 거부해야 한다.
        const owner = key(op === 'd' ? 'old' : 'new');
        const same = update && scope_col !== null ? `${owner} = replaying AND ${key('old')} = replaying` : `${owner} = replaying`;
        return [name, `CREATE TRIGGER ${ident(name)} AFTER ${event} ON ${ident(tbl)}
            WHEN (SELECT CASE WHEN recording THEN 1 WHEN ${same} THEN 0
                ELSE RAISE(ABORT, '_h_: 이동 중 다른 네임스페이스의 행이 바뀌었다.') END FROM _h_state)${changed} BEGIN
            ${immutable}
            ${body}
        END`];
    };
    return [
        createTrigger('i', 'INSERT', `
            ${badKey('new')}
            ${insertLogPrefix('new')}, 'i', ${encodedKey('new')}, ${rowGrade},
                ${jsonObject(cols.map((c) => `${text(c)}, json_array(NULL, ${encodedCell('new', c, 1)})`))});
            ${insertBlobs(cols.map((c) => [c, 1, `new.${ident(c)}`]))}`),
        createTrigger('u', 'UPDATE', `
            ${badKey('old', 'new')}
            ${insertLogPrefix('new')}, 'u', ${encodedKey('old')},
                ${highestOf(cols.map((c) => `CASE WHEN ${differs(c)} THEN ${grade(c)} ELSE 0 END`))},
                ${jsonObject(cols.map((c) => `${text(c)}, CASE WHEN ${differs(c)} THEN json_array(${encodedCell('old', c, 0)}, ${encodedCell('new', c, 1)}) END`))});
            ${insertBlobs(cols.flatMap((c): [string, number, string][] => [
                [c, 0, `CASE WHEN ${differs(c)} THEN old.${ident(c)} END`],
                [c, 1, `CASE WHEN ${differs(c)} THEN new.${ident(c)} END`],
            ]))}`),
        createTrigger('d', 'DELETE', `
            ${badKey('old')}
            ${insertLogPrefix('old')}, 'd', ${encodedKey('old')}, ${rowGrade},
                ${jsonObject(cols.map((c) => `${text(c)}, json_array(${encodedCell('old', c, 0)}, NULL)`))});
            ${insertBlobs(cols.map((c) => [c, 0, `old.${ident(c)}`]))}`),
    ];
}
