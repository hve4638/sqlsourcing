import type { Driver, Row } from './types';
import { HistoryError } from './types';

/** 식별자를 SQL 에 넣을 수 있게 감싼다. */
export const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;

// WHY: node:sqlite 는 큰따옴표 문자열을 거부한다. 라이브러리가 만드는 SQL 의 문자열은 작은따옴표만 쓴다.
/** 문자열을 SQL 리터럴로 만든다. */
export const text = (s: string): string => `'${s.replaceAll("'", "''")}'`;

/** 대소문자만 다른 이름을 SQLite 와 같은 기준으로 한 표기로 맞춘다. */
// WHY: SQLite 는 이름의 대소문자를 ASCII 글자에서만 가리지 않는다. `Éditions` 와 `éditions` 는 서로 다른 테이블이다.
//      `toLowerCase()` 는 둘을 같게 만든다.
export const fold = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** DB 가 글을 저장하는 인코딩. */
export type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be';
export const encodingOf = (d: Driver): Encoding => (d.get('PRAGMA encoding') as { encoding: string }).encoding.toLowerCase() as Encoding;

/** 앱이 넘긴 글(`label`, 저장점 이름)을 받는 매개변수 자리. 값은 `appText` 로 만든다. */
// WHY: 글을 DB 인코딩의 바이트로 바꿔서 hex 로 넘긴다. 글을 그대로 묶으면 드라이버와 SQLite 가 바꿀 수 있다.
//      bun:sqlite 는 글의 첫 문자가 U+FEFF 면 그 문자를 뗀다. UTF-16 DB 에서는 묶은 UTF-8 글이 UTF-16 으로 바뀌는데,
//      SQLite 3.50, 3.51 은 그때 U+FFFE 와 U+FFFF 를 U+FFFD 로 바꾼다. JSON 으로 넘겨도 함수의 결과가 같은 변환을 거친다.
//      BLOB 을 CAST 하면 바이트가 그대로 글이 된다. BLOB 을 바로 묶지 않고 unhex 를 거치는 이유는, SQLite 3.50 이
//      UTF-16 DB 에서 묶은 BLOB 을 CAST 할 때 그 바이트를 UTF-8 로 읽어서 변환하기 때문이다.
export const APP_TEXT = 'CAST(unhex(?) AS TEXT)';
/** 저장되는 모양의 글. 짝이 없는 대리 문자를 U+FFFD 로 바꾼다. 드라이버가 글을 묶을 때 하는 일과 같다. */
export const stored = (s: string): string => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase());
/** `APP_TEXT` 자리에 묶을 값. */
export function appText(d: Driver, s: string | null): string | null {
    if (s === null) return null;
    const t = stored(s), encoding = encodingOf(d);
    if (encoding === 'utf-8') return Array.from(new TextEncoder().encode(t), (b) => HEX[b]).join('');
    let out = '';
    for (let i = 0; i < t.length; i++) {
        const u = t.charCodeAt(i), high = HEX[u >> 8]!, low = HEX[u & 0xFF]!;
        out += encoding === 'utf-16be' ? high + low : low + high;
    }
    return out;
}
/** `APP_TEXT` 로 쓴 열을 읽는 식. 결과는 `readText` 로 푼다. */
// WHY: 글을 그대로 읽으면 node:sqlite 는 U+0000 앞까지만 돌려준다. hex 는 DB 인코딩의 바이트를 그대로 적는다.
export const appRead = (column: string): string => `iif(${column} IS NULL, NULL, hex(${column}))`;
/** `appRead` 로 읽은 값을 문자열로 바꾼다. NULL 은 null 이다. */
export function readText(encoding: Encoding, hex: string | null): string | null {
    if (hex === null) return null;
    if (encoding === 'utf-8') {
        const bytes = Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
        // ignoreBOM 이 없으면 TextDecoder 가 글 앞의 U+FEFF 를 뗀다.
        return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    }
    let out = '';
    for (let i = 0; i < hex.length; i += 4) {
        const a = hex.slice(i, i + 2), b = hex.slice(i + 2, i + 4);
        out += String.fromCharCode(parseInt(encoding === 'utf-16be' ? a + b : b + a, 16));
    }
    return out;
}

/** 파일(main)에 있는 테이블을 가리키는 이름. */
// WHY: 스키마 이름이 없으면 SQLite 는 연결의 TEMP 테이블을 먼저 찾는다. 앱이 기록하는 테이블과 같은 이름의
//      TEMP 테이블을 만들어 두면, 이동이 그 TEMP 테이블을 고친다.
export const table = (name: string): string => `main.${ident(name)}`;

/** `sqlite_master` 에 저장된 트리거 정의를 파일(main)에 트리거를 만드는 문장으로 바꾼다. */
// WHY: SQLite 는 트리거의 정의를 스키마 이름 없이 `CREATE TRIGGER 이름 ...` 으로 저장한다. 그대로 실행하면,
//      연결에 같은 이름의 TEMP 테이블이 있을 때 트리거가 그 TEMP 테이블에 걸린다.
export const mainTrigger = (sql: string): string => sql.replace(/^CREATE TRIGGER /, 'CREATE TRIGGER main.');

/**
 * 정수 매개변수 자리. 여러 테이블을 엮거나 정렬하는 문장에서 `?` 대신 쓴다.
 */
// WHY: better-sqlite3 는 SQLite 를 STAT4 로 빌드한다. 그 빌드는 실행 계획을 세울 때 `?` 에 묶인 값을 들여다보고,
//      그런 문장은 값을 다시 묶을 때마다 처음부터 컴파일한다. 기록 트리거가 걸린 테이블의 문장은 트리거까지
//      다시 컴파일해서 한 번에 130µs 가 넘게 든다. CAST 로 감싸면 값을 들여다보지 않는다.
export const INT = 'CAST(? AS INTEGER)';

/** `guarded` 가 감싼 연결마다, `atomic` 이 연 트랜잭션의 상태. */
const transactions = new WeakMap<Driver, { open: boolean; lost: boolean }>();

/** 조회 함수 두 개. */
export type Reads = Pick<Driver, 'get' | 'all'>;

/** `guarded` 가 감싼 연결마다, 앱이 쓴 조회 문장을 실행할 곳. */
const apps = new WeakMap<Driver, Reads>();

/** 앱이 쓴 조회 문장을 실행할 곳. 결과의 열 이름을 드라이버가 준 그대로 돌려준다. */
export const appReads = (d: Driver): Reads => apps.get(d) ?? d;

/** 결과 행의 열 이름에서 `테이블.` 을 뗀다. */
// WHY: `PRAGMA full_column_names = ON`(또는 `short_column_names = OFF`)이면 `SELECT value FROM _h_meta` 의 열 이름이
//      `value` 가 아닌 `_h_meta.value` 가 된다. 오래된 설정이지만 앱이 켤 수 있고, 켜면 라이브러리가 읽는 값이 모두
//      undefined 가 된다. 라이브러리의 문장에는 이름에 점이 든 열이 없으므로 마지막 점 뒤를 이름으로 쓴다.
function unqualify<T extends Row | undefined>(row: T): T {
    if (!row) return row;
    const keys = Object.keys(row);
    if (!keys.some((k) => k.includes('.'))) return row;
    return Object.fromEntries(keys.map((k) => [k.slice(k.lastIndexOf('.') + 1), row[k]])) as T;
}

/**
 * 연결을 감싼다. `atomic` 안에서 SQLite 가 트랜잭션을 스스로 끝내면, 그 `atomic` 이 끝날 때까지 모든 문장을 거부한다.
 */
// WHY: `INSERT OR ROLLBACK`, `RAISE(ROLLBACK)`, 디스크 가득 참 같은 오류는 문장만이 아니라 트랜잭션 전체를 되돌린다.
//      앱의 함수가 그 오류를 잡고 계속 쓰면, 그 문장들은 트랜잭션 밖에서 하나씩 바로 커밋된다.
export function guarded(raw: Driver): Driver {
    const tx = { open: false, lost: false };
    const call = <T>(fn: () => T): T => {
        if (tx.lost) throw new HistoryError('SQLite 가 이 트랜잭션을 이미 되돌렸다. 앞에서 실패한 문장이 트랜잭션 전체를 끝냈다.');
        try { return fn(); }
        catch (err) {
            if (tx.open && ended(raw)) tx.lost = true;
            throw err;
        }
    };
    // 앱의 조회는 드라이버가 문장을 다시 쓰지 않는 조회를 내놓으면 그것으로 실행한다(`Driver.fresh`).
    // 라이브러리의 조회는 열 이름이 고정되어 있어서 캐시된 문장을 쓴다.
    const reads = raw.fresh ?? raw;
    const app: Reads = {
        get: (sql, params) => call(() => reads.get(sql, params)),
        all: (sql, params) => call(() => reads.all(sql, params)),
    };
    const d: Driver = {
        exec: (sql) => call(() => raw.exec(sql)),
        run: (sql, params) => call(() => raw.run(sql, params)),
        get: (sql, params) => unqualify(call(() => raw.get(sql, params))),
        all: (sql, params) => {
            const rows = call(() => raw.all(sql, params));
            // 열 이름은 모든 행이 같으므로 첫 행만 본다.
            return rows.length > 0 && Object.keys(rows[0]!).some((k) => k.includes('.')) ? rows.map(unqualify) : rows;
        },
        close: () => raw.close(),
    };
    transactions.set(d, tx);
    apps.set(d, app);
    return d;
}

/** 연 트랜잭션이 없는지. 문장이 실패한 뒤에만 부른다. */
// WHY: SQLite 에는 트랜잭션이 열려 있는지 알려 주는 SQL 이 없다. BEGIN 은 트랜잭션 안에서만 실패한다.
function ended(d: Driver): boolean {
    try { d.exec('BEGIN'); }
    catch { return false; }
    d.exec('ROLLBACK');
    return true;
}

/** 쓰기 트랜잭션을 열고 `fn` 을 실행한다. `commit` 이 참이고 `fn` 이 던지지 않았을 때만 커밋하고, 그 밖에는 되돌린다. */
function transact<T>(d: Driver, commit: boolean, fn: () => T): T {
    const tx = transactions.get(d);
    d.exec('BEGIN IMMEDIATE');
    if (tx) tx.open = true;
    let committed = false;
    try {
        const result = fn();
        if (commit) {
            d.exec('COMMIT');
            committed = true;
        }
        return result;
    }
    finally {
        if (!committed) {
            // SQLite 가 이미 트랜잭션을 끝낸 오류(디스크 가득 참 등)에서는 ROLLBACK 이 실패한다.
            try { d.exec('ROLLBACK'); }
            catch { /* 되돌릴 트랜잭션이 없다 */ }
        }
        if (tx) tx.open = tx.lost = false;
    }
}

/** `fn` 을 트랜잭션 하나로 실행한다. 던지면 되돌린다. */
export const atomic = <T>(d: Driver, fn: () => T): T => transact(d, true, fn);

/** `fn` 을 트랜잭션 하나로 실행하고, 끝나면 커밋하지 않고 항상 되돌린다. */
export const discarded = <T>(d: Driver, fn: () => T): T => transact(d, false, fn);

/**
 * `fn` 안의 조회들이 파일의 같은 시점을 읽게 한다. 이미 트랜잭션 안이면 그대로 실행한다.
 */
// WHY: 문장 하나는 한 시점을 읽지만, 문장 둘 사이에는 다른 연결의 커밋이 낄 수 있다. 압축은 기록을 지우고 새 id 로 다시 넣어서,
//      한 문장이 읽은 기록의 id 를 다음 문장이 찾지 못한다. 읽기 트랜잭션으로 묶으면 처음 읽은 시점이 끝까지 유지된다.
export function snapshot<T>(d: Driver, fn: () => T): T {
    if (transactions.get(d)?.open) return fn();
    // 앱이 연결에 직접 연 트랜잭션 안이면 BEGIN 이 실패한다. 그 트랜잭션이 이미 한 시점을 읽고 있다.
    try { d.exec('BEGIN'); }
    catch { return fn(); }
    try { return fn(); }
    finally {
        try { d.exec('COMMIT'); }
        catch { /* SQLite 가 이미 끝냈다 */ }
    }
}

/**
 * 앱이 넘긴 함수의 결과가 Promise 면 던진다. `what` 은 오류 메시지에 넣을 이름이다.
 * 트랜잭션은 함수가 돌아오는 즉시 커밋한다. 비동기 함수가 그 뒤에 한 일은 트랜잭션 밖에서 일어난다.
 */
export function sync<T>(result: T, what: string): T {
    const then = (result as { then?: unknown } | null)?.then;
    if (typeof then === 'function') {
        // WHY: 이 Promise 는 호출한 쪽에 돌려주지 않는다. 함수가 나중에 실패하면 아무도 받지 않은 거부가 되고,
        //      Node 는 처리되지 않은 거부로 프로세스를 끝낸다. 잘못 쓴 것은 아래의 오류로 이미 알렸으므로 거부는 받아서 버린다.
        try { then.call(result, undefined, () => { /* 아래에서 이미 던졌다 */ }); }
        catch { /* then 이 던져도 알릴 오류는 같다 */ }
        throw new HistoryError(`${what} 에 넘긴 함수가 Promise 를 돌려줬다. 함수가 끝나기 전에 커밋되므로 동기 함수만 쓸 수 있다.`);
    }
    return result;
}

/**
 * `fn` 안의 INSERT 가 연결의 `last_insert_rowid()` 를 바꾸지 않게 한다. `fn` 이 던져도 값을 되돌린다.
 * 트랜잭션 밖에서 부르면, SQLite 가 `fn` 안의 트랜잭션을 스스로 끝낸 뒤에도 되돌릴 수 있다.
 */
// WHY: 앱의 SQL 은 last_insert_rowid() 로 자기의 직전 INSERT 를 가리킨다. 라이브러리가 버전 행을 넣으면 그 값이 바뀐다.
//      SQLite 에는 이 값을 정하는 SQL 이 없어서, 기억해 둔 rowid 로 임시 테이블에 한 행을 넣는 것으로 되돌린다.
// WHY: 값은 글로 꺼낸다. 2^53 보다 큰 rowid 가 number 에서 깨지기 때문이다.
// WHY: ROLLBACK 은 last_insert_rowid() 를 되돌리지 않는다. 그래서 실패해서 되돌아가는 경우에도 값을 다시 넣는다.
export function keepRowid<T>(d: Driver, fn: () => T): T {
    const read = (): string => (d.get('SELECT CAST(last_insert_rowid() AS TEXT) AS v') as { v: string }).v;
    const saved = read();
    const restore = (): void => {
        // WHY: 값이 그대로면 아무것도 쓰지 않는다. `PRAGMA query_only = ON` 인 연결은 TEMP 테이블에도 쓸 수 없다.
        //      읽기만 하는 연결에서 최신인 파일을 여는 일이 여기서 실패하면 안 된다. TEMP 에 쓴 행은 total_changes() 에도 잡힌다.
        if (read() === saved) return;
        // WHY: 테이블이 있다고 기억해 두지 않고, 지우는 문장이 실패하면 만든다. 앱의 transaction 안에서 처음 만들면
        //      그 트랜잭션이 되돌아갈 때 테이블도 사라진다. 매번 `CREATE ... IF NOT EXISTS` 를 먼저 실행하면 쓰기마다 문장이 는다.
        try { d.run('DELETE FROM temp._h_rowid'); }
        catch { d.exec('CREATE TEMP TABLE IF NOT EXISTS _h_rowid (v INTEGER)'); }
        d.run('INSERT INTO temp._h_rowid (rowid) VALUES (CAST(? AS INTEGER))', [saved]);
    };
    let result: T;
    try { result = fn(); }
    catch (err) {
        try { restore(); }
        catch { /* SQLite 가 끝낸 트랜잭션 안이라서 문장을 실행할 수 없다 */ }
        throw err;
    }
    restore();
    return result;
}

/**
 * 외래 키 동작을 끈 채로 `fn` 을 실행한다.
 * `fn` 안에서 트랜잭션을 열어야 한다. 이 설정은 트랜잭션 안에서는 바뀌지 않는다.
 * @param fn 원래 외래 키 검사가 켜져 있었는지를 인자로 받는다.
 * @returns `fn` 의 결과
 */
export function withoutForeignKeys<T>(d: Driver, fn: (wasOn: boolean) => T): T {
    const wasOn = Number((d.get('PRAGMA foreign_keys') as { foreign_keys: number }).foreign_keys) === 1;
    if (!wasOn) return fn(false);
    d.exec('PRAGMA foreign_keys = OFF');
    try { return fn(true); }
    finally { d.exec('PRAGMA foreign_keys = ON'); }
}
