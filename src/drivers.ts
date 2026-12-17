// 드라이버 어댑터. 런타임마다 다른 부분은 여기뿐이다.
// 각 함수는 이미 연 연결을 받는다. 네이티브 모듈을 직접 불러오지 않으므로 쓰지 않는 드라이버는 설치하지 않아도 된다.

import type { Driver, Row } from './types';

type Params = readonly unknown[];

interface Statement {
    // node:sqlite 는 changes 를 number | bigint 로 선언한다. 어댑터가 number 로 바꾼다.
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    finalize?(): unknown;
    /** 문장에 있는 매개변수 자리의 수(bun:sqlite). */
    paramsCount?: number;
}

/** `bun:sqlite` 의 `Database`, `node:sqlite` 의 `DatabaseSync`, `better-sqlite3` 의 `Database` 에서 쓰는 부분. */
export interface PreparingDatabase {
    exec(sql: string): unknown;
    prepare(sql: string): Statement;
    close(): unknown;
}

const NONE: Params = [];

/** `bun:sqlite` 연결을 감싼다. */
export function bunSqlite(db: PreparingDatabase): Driver {
    // WHY: Database.query 의 캐시를 쓰지 않는다. 그 캐시는 문장 20개에서 더 늘지 않는데, 라이브러리가 여는 동안
    //      실행하는 문장만으로 다 찬다. 그러면 자주 쓰는 문장이 캐시에 들지 못해 매번 다시 컴파일된다.
    // WHY: bun:sqlite(1.3)는 인자 없이 실행한 문장에 값을 묶지 않고, 앞선 실행에서 묶은 값을 그대로 둔다. 캐시한 문장을
    //      다시 쓰면 `INSERT ... VALUES (coalesce(?, 10))` 을 값 없이 실행했을 때 앞에서 넘긴 값이 들어간다. 새로 준비한
    //      문장은 그 자리가 NULL 이다. 그래서 인자가 없으면 자리 수만큼 NULL 을 묶는다. 인자가 하나라도 있으면 bun 이
    //      모든 자리를 다시 묶거나 수가 맞지 않는다고 던진다.
    const changes = db.prepare('SELECT changes() AS n');
    const driver = preparing(db, {
        blank: (s) => (s.paramsCount ? Array<null>(s.paramsCount).fill(null) : NONE),
        // WHY: bun:sqlite 의 changes 는 트리거가 바꾼 행까지 센다. 기록 트리거가 항상 돌기 때문에
        //      그대로 쓰면 node:sqlite, better-sqlite3 와 값이 달라진다.
        changes: () => Number((changes.get() as { n: number | bigint }).n),
    });
    // WHY: bun:sqlite(1.3)는 묶는 글의 첫 문자가 U+FEFF 면 그 문자 하나를 떼고 저장한다. 이름이 그 문자로 시작하는 열(CSV 의
    //      첫 머리글에 남은 바이트 순서 표시)을 라이브러리가 찾지 못하고, 앱이 넘긴 값도 달라진다. 정확히 하나만 떼므로
    //      하나를 더 붙여서 넘긴다. 이 동작이 없는 판에서는 붙이지 않도록, 연결마다 한 번 확인한다.
    const stripsBom = Number((db.prepare('SELECT length(?) AS n').get('\uFEFF') as { n: number | bigint }).n) === 0;
    const startsWithBom = (p: unknown): p is string => typeof p === 'string' && p.charCodeAt(0) === 0xFEFF;
    const bomSafe = (v: unknown): unknown => (startsWithBom(v) ? `\uFEFF${v}` : v);
    // WHY: bun:sqlite 는 이름 매개변수를 `[{ $slug: 값 }]` 처럼 객체로 받고, 그 안의 글도 첫 문자를 뗀다. 객체를 미리 읽어서
    //      복사하지 않는다. bun 은 문장에 나온 이름의 자체 속성만(열거되지 않는 것도) 한 번씩 읽는데, 미리 복사하면
    //      읽는 속성과 횟수가 달라진다. 문장이 쓰지 않는 getter 가 실행되고, getter 인 값은 두 번 읽힌다. 그래서 bun 이
    //      읽는 순간에 값을 고쳐 주는 Proxy 를 넘긴다. 대상을 빈 객체로 두는 이유는, 원래 객체가 얼어 있으면 Proxy 가
    //      고친 값을 돌려줄 수 없기 때문이다.
    const bomSafeParam = (p: unknown): unknown => {
        if (typeof p !== 'object' || p === null || ArrayBuffer.isView(p)) return bomSafe(p);
        // bun 은 배열을 위치 매개변수의 목록으로 받는다.
        if (Array.isArray(p)) return Array.from(p, bomSafe);
        return new Proxy({}, {
            get: (_, k) => bomSafe(Reflect.get(p, k)),
            getOwnPropertyDescriptor: (_, k) => {
                const d = Reflect.getOwnPropertyDescriptor(p, k);
                return d && { ...d, configurable: true };
            },
        });
    };
    const bomSafeParams = (params?: readonly unknown[]): readonly unknown[] | undefined => (stripsBom && params ? Array.from(params, bomSafeParam) : params);
    // WHY: bun:sqlite(1.3)의 문장은 처음 실행할 때의 결과 열 목록을 계속 쓴다. 그 뒤에 열이 추가되거나(`SELECT *`),
    //      열 이름의 표기가 바뀌거나(`RENAME COLUMN`), `PRAGMA full_column_names` 가 바뀌어도 오류 없이 예전 열과 예전
    //      이름으로 행을 만든다. 다른 연결이 스키마를 바꾼 경우도 같다. 그래서 앱의 조회는 문장을 매번 새로 준비한다.
    //      라이브러리의 조회는 열 이름이 고정되어 있고 쓰기마다 여러 번 실행되므로 캐시를 쓴다.
    const once = <T>(sql: string, fn: (s: Statement) => T): T => {
        const s = db.prepare(sql);
        try { return fn(s); }
        finally { s.finalize?.(); }
    };
    return {
        ...driver,
        fresh: {
            get: (sql, params) => once(sql, (s) => (s.get(...(bomSafeParams(params) ?? NONE)) ?? undefined) as Row | undefined),
            all: (sql, params) => once(sql, (s) => s.all(...(bomSafeParams(params) ?? NONE)) as Row[]),
        },
        get: (sql, params) => driver.get(sql, bomSafeParams(params)),
        all: (sql, params) => driver.all(sql, bomSafeParams(params)),
        run: (sql, params) => driver.run(sql, bomSafeParams(params)),
    };
}

/** `node:sqlite` 의 `DatabaseSync` 연결을 감싼다. */
export function nodeSqlite(db: PreparingDatabase): Driver {
    return preparing(db);
}

/** `better-sqlite3` 연결을 감싼다. */
export function betterSqlite3(db: PreparingDatabase): Driver {
    return preparing(db);
}

const CACHE_LIMIT = 500;

/** 문장의 첫 낱말. 앞의 공백, 주석, 빈 문장(`;`)은 건너뛴다. */
const FIRST_WORD = /^(?:[\s;]+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*([A-Za-z]+)/;
/** 행을 바꾸는 문장인지. `unknown` 은 첫 낱말만으로는 알 수 없는 문장이다. */
type Writes = 'yes' | 'no' | 'unknown';
const WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE']);
// WHY: 행을 바꾸지 않는다고 확실히 아는 낱말만 적는다. 목록에 없는 낱말, `WITH`, 낱말을 읽지 못한 문장은 모두 `unknown` 이다.
//      쓰기를 `no` 로 잘못 가르면 성공한 UPDATE 가 0 행을 바꿨다고 알리게 된다. 문장 앞의 `;` 를 건너뛰지 않았을 때 그랬다.
const READS = new Set(['SELECT', 'VALUES', 'CREATE', 'DROP', 'ALTER', 'PRAGMA', 'BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE',
    'ATTACH', 'DETACH', 'VACUUM', 'ANALYZE', 'REINDEX', 'EXPLAIN']);
function writes(sql: string): Writes {
    const word = FIRST_WORD.exec(sql)?.[1]?.toUpperCase() ?? '';
    return WRITES.has(word) ? 'yes' : READS.has(word) ? 'no' : 'unknown';
}

interface PreparingOptions {
    /** 인자 없이 실행할 때 문장에 묶을 값. 다시 쓰는 문장에 앞선 값이 남는 드라이버가 넘긴다. */
    blank?: (s: Statement) => Params;
    /** 방금 실행한 문장이 직접 바꾼 행 수. 드라이버가 돌려주는 값을 쓸 수 없을 때 넘긴다. */
    changes?: () => number;
}

/** 준비한 문장을 캐시에 두고 다시 쓰는 드라이버를 만든다. */
function preparing(db: PreparingDatabase, options: PreparingOptions = {}): Driver {
    // WHY: 쓰기 한 번에 라이브러리가 고정된 문장을 여러 개 실행한다. 매번 prepare 하면 그 비용이 쓰기마다 붙는다.
    const cache = new Map<string, { s: Statement; blank: Params; writes: Writes }>();
    const cachedStatement = (sql: string, params: Params): [Statement, Params, Writes] => {
        let c = cache.get(sql);
        if (!c) {
            // 값을 SQL 에 이어 붙이는 앱에서도 캐시가 끝없이 자라지 않게 한다.
            if (cache.size >= CACHE_LIMIT) cache.clear();
            const s = db.prepare(sql);
            cache.set(sql, c = { s, blank: options.blank?.(s) ?? NONE, writes: writes(sql) });
        }
        return [c.s, params.length === 0 ? c.blank : params, c.writes];
    };
    let totals: Statement | undefined;
    const total = (): number => Number(((totals ??= db.prepare('SELECT total_changes() AS n')).get() as { n: number | bigint }).n);
    return {
        exec: (sql) => { db.exec(sql); },
        run: (sql, params = NONE) => {
            const [s, p, kind] = cachedStatement(sql, params);
            // WHY: SQLite 의 changes() 는 INSERT, UPDATE, DELETE 가 끝날 때만 그 문장의 값이 된다. 다른 문장 뒤에는 앞선 문장의
            //      값이 그대로 있거나(이미 있는 색인의 `CREATE INDEX IF NOT EXISTS`, PRAGMA), SQLite 가 안에서 한 쓰기의 값이
            //      들어 있다(FTS5 테이블을 만들면 1). 어느 쪽도 그 문장이 바꾼 행 수가 아니어서 0 을 준다.
            //      어느 쪽인지 모르는 문장(`WITH ... INSERT` 등)은 total_changes() 가 달라졌을 때만 값을 읽는다.
            const before = kind === 'unknown' ? total() : 0;
            const r = s.run(...p);
            const changed = kind === 'yes' || (kind === 'unknown' && total() !== before);
            return { changes: changed ? options.changes?.() ?? Number(r.changes) : 0, lastInsertRowid: r.lastInsertRowid };
        },
        get: (sql, params = NONE) => {
            const [s, p] = cachedStatement(sql, params);
            return (s.get(...p) ?? undefined) as Row | undefined;
        },
        all: (sql, params = NONE) => {
            const [s, p] = cachedStatement(sql, params);
            return s.all(...p) as Row[];
        },
        close: () => {
            cache.clear();
            db.close();
        },
    };
}
