// 라이브러리가 밖에 내보이는 타입과 계약.

/** 조회 결과의 한 행. */
export type Row = Record<string, unknown>;

/** 쓰기 문장 하나의 결과. */
export interface RunResult {
    /** 문장이 직접 바꾼 행 수. 트리거가 바꾼 행은 세지 않는다. */
    changes: number;
    /**
     * 드라이버가 준 값 그대로다. 드라이버의 기본 설정은 정수를 number 로 주므로 2^53 보다 큰 rowid 는 가까운 값으로 바뀐다.
     * 조회 결과의 정수도 같다. 그런 값을 다루려면 드라이버에서 정수를 bigint 로 받는 설정을 켠다.
     * SQL 의 `last_insert_rowid()` 는 설정과 상관없이 정확하다.
     */
    lastInsertRowid: number | bigint;
}

/**
 * 라이브러리가 DB 연결에 요구하는 기능. 모두 동기 방식이다.
 * 조회 결과의 정수는 number 로 주든 bigint 로 주든 된다(예: better-sqlite3 의 `defaultSafeIntegers`).
 * `bunSqlite`, `nodeSqlite`, `betterSqlite3` 가 이 형태로 감싸 준다.
 */
export interface Driver {
    /** 여러 문장을 실행한다. 결과는 돌려주지 않는다. */
    exec(sql: string): void;
    /** 문장 하나를 실행한다. `changes` 에 트리거가 바꾼 행을 넣으면 안 된다. 행을 바꾸지 않은 문장(DDL, PRAGMA, SELECT)은 0 이어야 한다. */
    run(sql: string, params?: readonly unknown[]): RunResult;
    get(sql: string, params?: readonly unknown[]): Row | undefined;
    all(sql: string, params?: readonly unknown[]): Row[];
    /**
     * 선택. 준비한 문장을 다시 쓰지 않는 조회다. 있으면 앱이 넘긴 조회 문장(`History.get`, `History.all`, 마이그레이션 도구의
     * `get`, `all`)은 이것으로 실행한다. 없으면 위의 `get`, `all` 로 실행한다.
     * 준비한 문장을 다시 쓰면 결과의 열 이름이 낡는 드라이버를 위한 것이다(`bunSqlite` 가 내놓는다).
     */
    fresh?: Pick<Driver, 'get' | 'all'>;
    close(): void;
}

/**
 * 열의 압축 등급. 지정하지 않은 열은 약한 압축의 경계가 되고 강한 압축에서는 합쳐진다.
 * - `weak`: 약한 압축에서도 합쳐진다. 중간 값이 사라져도 되는 열에 쓴다(예: 본문).
 * - `keep`: 강한 압축에서도 경계가 된다. 바뀐 시점을 잃으면 안 되는 열에 쓴다.
 */
export type Grade = 'weak' | 'keep';
export type Grades = Record<string, Grade>;

/** 글과 정수는 서로 다른 이름이다. 정수는 안전한 number 또는 64비트 bigint 로 넘긴다. */
export type Namespace = string | number | bigint;
export type ScopeRule = { name: Namespace; column?: never } | { column: string; name?: never };

/** 마이그레이션 안에서 쓰는 도구. 여기서 한 변경은 기록하지 않는다. */
export interface MigrationContext {
    exec(sql: string): void;
    run(sql: string, params?: readonly unknown[]): RunResult;
    get<T = Row>(sql: string, params?: readonly unknown[]): T | undefined;
    all<T = Row>(sql: string, params?: readonly unknown[]): T[];
    /**
     * 테이블의 변경을 기록하기 시작한다. 이미 기록 중이면 등급을 통째로 바꾼다.
     * 테이블에는 기본 키가 있어야 한다. 가상 테이블과 뷰는 기록할 수 없다.
     * 기록하는 테이블에 기본 키 값이 NULL 이거나 실수(REAL)인 행을 쓰면 그 문장이 SQL 오류로 실패한다.
     * 테이블 이름을 바꾸면 새 이름으로 다시 불러야 한다.
     * 등급의 열 이름은 대소문자를 가리지 않는다. 등급을 준 열을 나중의 마이그레이션에서 지우거나 다른 이름으로 바꾸면,
     * 같은 마이그레이션에서 `track` 을 다시 불러야 한다. 부르지 않으면 그 마이그레이션이 실패한다.
     * @throws {HistoryError} 테이블이 없거나, 기본 키가 없거나, 등급에 없는 열이 있을 때
     */
    track(table: string, grades?: Grades): void;
    /**
     * 테이블 전체를 한 이름에 등록하거나({ name }), 행의 열 값으로 이력을 나눈다({ column }).
     * 열 값은 TEXT 또는 INTEGER 여야 하고 변경할 수 없다. 같은 이름은 여러 테이블에 걸쳐 한 이력을 이룬다.
     * 과거 행을 독립적으로 복원할 수 있게 기본 키, UNIQUE, 외래 키는 소속별로 설계한다.
     * 등급과 다시 등록하는 방법은 track 과 같다.
     */
    trackScoped(table: string, rule: ScopeRule, grades?: Grades): void;
    /** 테이블의 기록을 멈춘다. 이미 남은 기록은 지우지 않는다. */
    untrack(table: string): void;
    /**
     * 사용자 트리거를 되돌리기와 가지 이동 중에도 실행하게 한다.
     * 기록하는 테이블에 걸린 사용자 트리거는 이동 중에 실행하지 않는 것이 기본이다. 트리거가 한 일이 이미 기록에 있기 때문이다.
     * 기록할 수 없는 테이블(예: FTS 검색 색인)을 맞추는 트리거만 등록한다.
     *
     * 이동은 추가를 삭제로, 삭제를 추가로 거꾸로 적용한다. 압축이 합친 버전에서는 다른 행과 UNIQUE 값이나
     * 기본 키가 얽힌 수정이 삭제와 추가로 적용될 수 있다. 그래서 한 테이블을 맞추는 트리거는 추가, 수정, 삭제를
     * 모두 만들어서 등록한다.
     *
     * 등록한 트리거는 기록하는 테이블을 고치면 안 된다. 그 변경은 기록에 이미 있어서 이동 중에 두 번 일어난다.
     * 연결의 `foreign_keys` 가 켜져 있으면, 등록한 트리거가 고친 테이블에 걸린 외래 키도 이동 끝에 검사한다.
     *
     * 기록하는 테이블에 건 TEMP 트리거도 이동 중에 실행하지 않는다. TEMP 트리거는 등록할 수 없다.
     * TEMP 트리거가 자신을 실행시킨 행을 다시 고치면 안 된다. SQLite 는 TEMP 트리거를 기록 트리거보다 먼저 실행해서
     * 기록의 순서가 뒤바뀌고, 그 버전은 되돌릴 수 없게 된다. 그런 트리거는 TEMP 가 아닌 트리거로 만든다.
     */
    replayTrigger(name: string): void;
}

/**
 * 스키마 변경 한 단계. 목록의 순서가 적용 순서이고, 한 번 배포한 항목은 고치거나 빼지 않는다.
 * 한 단계는 트랜잭션 하나로 적용된다. 실행하는 동안 외래 키 검사는 꺼져 있고, 끝날 때 한 번 검사한다.
 *
 * 동기 함수여야 한다. Promise 를 돌려주면 `openHistory` 가 `HistoryError` 를 던지고 그 단계를 되돌린다.
 * `m` 은 함수가 돌아온 뒤에는 쓸 수 없다.
 */
export type Migration = (m: MigrationContext) => void;

export interface OpenOptions {
    migrations?: readonly Migration[];
}

export interface WriteOptions {
    /** 버전에 붙이는 짧은 설명. 기록 목록을 보여 줄 때 쓴다. */
    label?: string;
    /**
     * 이 쓰기가 근거로 삼은 버전. 앱이 내용을 읽을 때 함께 읽어 둔 `head` 를 넘긴다.
     * 그 버전과 지금의 현재 위치 사이에 있는 버전이 이 쓰기와 같은 곳을 바꿨으면 `ConflictError` 를 던지고 쓰기를 되돌린다.
     * 같은 곳은 같은 테이블의 같은 행(기본 키 값이 같은 행)에서 다음 중 하나다.
     * - 둘 다 수정이고 바꾼 열이 하나라도 겹친다.
     * - 둘 중 하나가 그 행을 넣었거나 지웠다.
     *
     * 사이에 있는 버전은 `base` 에서 현재 위치로 이동할 때 거치는 버전이다. 되돌려진 버전도 들어간다.
     * 둘 중 한쪽이 기본 키 값을 바꾼 수정이면 행을 따라갈 수 없어서, 그 테이블에서는 행을 가리지 않고 같은 곳으로 본다.
     * `base` 가 없는 버전이거나(압축으로 합쳐진 버전도 없는 버전이다) 마지막 마이그레이션보다 앞이면 `ConflictError` 다.
     * 기록하지 않는 테이블은 검사하지 않는다. 이 쓰기가 읽기만 한 행도 검사하지 않는다.
     * 이 쓰기가 실제로 바꾼 행만 본다. 그 사이에 지워져서 `WHERE` 에 맞지 않게 된 행은 바뀌지 않았으므로 겹침이 아니다.
     * 고른 행이 모두 바뀌어야 하는 쓰기는 앱이 같은 `transaction` 안에서 `RunResult.changes` 를 세어서 다르면 던진다.
     * 검사는 쓰기 잠금을 잡은 채로 하고, 걸리는 시간은 `base` 와 현재 위치 사이의 변경 수에 비례한다(버전 100개에 0.5ms,
     * 3만 개에 0.1초 쯤). 겹친 버전이 여럿이면 `ConflictError` 는 그중 하나를 알려 준다.
     *
     * 가장 바깥의 `transaction` 이나 `run` 에만 줄 수 있다. 안쪽에 주면 `HistoryError` 다.
     */
    base?: number;
}

export interface RevertOptions {
    /** 새 버전에 붙이는 짧은 설명. */
    label?: string;
}

export interface VersionsOptions {
    /** 조건에 맞는 버전 중에서 id 가 가장 큰 것부터 이 수만큼만 돌려준다. 돌려주는 순서는 그대로 id 순서다. */
    last?: number;
    /** id 가 이 값보다 작은 버전만 돌려준다. 앞 쪽을 이어서 읽을 때, 받은 목록의 첫 id 를 넘긴다. */
    before?: number;
    /** 처음 상태에서 이 버전까지 부모를 따라 이어진 버전만 돌려준다. 이 버전도 들어간다. 다른 가지의 버전은 빠진다. */
    pathTo?: number;
}

/**
 * - `normal`: 라이브러리를 거친 쓰기
 * - `external`: 라이브러리 밖에서 한 쓰기를 묶은 것
 * - `migration`: 마이그레이션. 이 버전보다 앞으로는 이동할 수 없다.
 */
export type VersionKind = 'normal' | 'external' | 'migration';

export interface Version {
    id: number;
    /** 부모 버전. 0 은 아무 기록도 없는 처음 상태다. */
    parent: number;
    /**
     * 만든 시각(ms). `transaction` 이 시작한 때가 아니고 버전이 확정된 때다. 합친 버전은 마지막 버전의 시각이다.
     * `transaction` 안에서 `versions` 로 읽은, 만들고 있는 버전의 시각은 읽은 때의 시각이다.
     */
    at: number;
    kind: VersionKind;
    /** 압축이 여러 버전을 합쳐 만든 버전인지. */
    merged: boolean;
    label: string | null;
}

/** 버전 하나가 행 하나에 한 일. */
export interface Change {
    table: string;
    op: 'insert' | 'update' | 'delete';
    /** 그 행의 기본 키 열과 값. 수정과 삭제에서는 바뀌기 전의 키이고, 추가에서는 넣은 행의 키다. */
    key: Row;
    /** 바뀐 열의 이전 값. 추가에서는 비어 있고, 삭제에서는 모든 열이 들어 있다. */
    before: Row;
    /** 바뀐 열의 새 값. 삭제에서는 비어 있고, 추가에서는 모든 열이 들어 있다. */
    after: Row;
}

export interface SavePoint {
    id: number;
    version: number;
    name: string;
    at: number;
}

/**
 * - `weak`: 모든 열이 `weak` 인 변경만 있는 버전을 앞 버전과 합친다.
 * - `strong`: `keep` 열을 바꾸지 않은 버전을 앞 버전과 합친다.
 */
export type CompressLevel = 'weak' | 'strong';

export interface CompressOptions {
    /** 만든 지 이 시간(ms)이 지난 버전끼리만 합친다. 합쳐지는 두 버전이 모두 이 시간보다 오래되어야 한다. 없으면 모든 버전이 대상이다. */
    olderThan?: number;
    /**
     * 한 번의 호출에서 읽을 기록의 한도. 합치는 버전들이 가진 변경(`changes(버전)` 의 원소)의 수를 더한 값이 이 값을 넘지 않는다.
     * 압축은 쓰기 잠금을 잡고 실행하고, 걸리는 시간은 읽는 변경의 수에 비례한다. 다른 연결이 쓰는 중인 파일에서는
     * 이 값을 주고 0 을 돌려줄 때까지 여러 번 부른다. 호출 사이에 다른 연결이 쓸 수 있다.
     * 이미 합친 버전도 가진 변경의 수만큼 센다. 그래서 변경이 이 값보다 많은 버전은 이 값을 주는 동안에는 더 합쳐지지 않는다.
     * 합칠 버전을 고르는 일은 이 한도에 들어가지 않는다. `olderThan` 보다 오래된 버전을 훑는 데 버전 1만 개에 30ms 쯤 걸린다.
     * 없으면 한도 없이 한 번에 합친다.
     */
    maxChanges?: number;
}

/**
 * 기록이 붙은 DB. 읽기와 쓰기는 평범한 SQL 로 한다.
 *
 * - 이름이 `_h_` 로 시작하는 테이블, 트리거, 열은 라이브러리가 쓴다.
 * - 한 번에 하나의 `History` 만 쓰기를 한다고 가정하지 않는다. 버전과 현재 위치는 모두 DB 파일에 있다.
 * - 드라이버가 던진 SQL 오류는 그대로 전달한다.
 */
export interface History {
    /**
     * 같은 연결에서 지정한 네임스페이스의 이력을 다룬다. openHistory 의 반환값은 기본 이력을 다룬다.
     * SQL 조회에 조건을 덧붙이지 않는다. run 과 transaction 으로 다른 이력의 행까지 바꾸면 전체를 되돌린다.
     * 어느 핸들에서든 close 를 부르면 연결이 닫힌다.
     */
    scope(name: Namespace): History;

    /**
     * 지금 테이블 내용이 해당하는 버전. 아무 기록도 없으면 0 이다.
     *
     * 현재 위치는 파일의 네임스페이스마다 하나다. 다른 연결이 같은 이력에서 쓰거나 이동하면 이 값도 바뀐다.
     * `transaction` 의 `fn` 안에서는 쓰기 잠금을 잡은 뒤여서 다른 연결이 이 값을 바꿀 수 없다. `fn` 이 기록하는 테이블을
     * 아직 바꾸지 않았으면 시작하기 직전의 값이고, 바꾼 뒤에는 이 `transaction` 이 만드는 버전이다.
     *
     * 라이브러리는 SQL 의 뜻을 바꾸지 않는다. 두 연결이 같은 행을 읽고 차례로 쓰면 나중 쓰기가 앞의 쓰기를 덮고,
     * 두 쓰기가 모두 버전으로 남는다. 오래된 내용으로 쓰는 것을 막으려면 앱이 조건을 넣는다.
     * - 버전으로 막기: `transaction` 하나 안에서 `head` 와 내용을 함께 읽어 두고, 저장하는 `fn` 안에서 `head` 가 달라졌으면 던진다.
     *   `head` 와 내용을 따로 읽으면 그 사이에 다른 연결이 쓰고 되돌렸을 때 `head` 는 같은데 읽은 내용은 다를 수 있다.
     *   `head` 는 `fn` 에서 쓰기보다 먼저 비교한다. 쓰는 `transaction` 안에서 `head` 와 내용을 읽을 때는 마지막 쓰기 뒤에
     *   읽는다. 그 뒤에 더 쓰면 읽은 내용은 그 버전의 내용이 아니다. 던진 `transaction` 에서 읽은 `head` 는 버린다.
     *   그 번호는 다음 버전이 다시 쓴다.
     * - 값으로 막기: 값과 `typeof(열)` 을 함께 읽어 두고, UPDATE 의 WHERE 에 `typeof(열) = ? AND 열 COLLATE BINARY IS ?` 를
     *   넣는다. 라이브러리는 값의 타입이나 대소문자만 바뀐 수정도 변경으로 기록한다. `typeof` 를 빼면 정수 1 과 실수 1.0 을,
     *   그리고 바이트가 같은 글과 BLOB 을 같다고 본다. `COLLATE BINARY` 를 빼면 `NOCASE` 열에서 대소문자만 바뀐 값을
     *   같다고 본다. 드라이버가 저장된 값을 그대로 돌려주지 않으면 이 비교는 틀린다. `node:sqlite` 는 U+0000 이 든 글을
     *   그 앞까지만 돌려준다. 그런 글이 있을 수 있으면 `CAST(열 AS BLOB)` 으로 읽고 `CAST(열 AS BLOB) IS ?` 로 비교한다.
     *   이때도 `typeof` 는 함께 비교한다.
     *
     * 값으로 막는 방법은 조건이 많다. 값의 종류를 가리지 않고 막으려면 버전으로 막는다.
     * - 라이브러리에 맡기기: 읽어 둔 `head` 를 쓰기의 `base` 로 넘긴다(`WriteOptions.base`). 같은 행의 같은 열을 다른 버전이
     *   바꿨을 때만 거부하므로, 서로 다른 곳을 고친 쓰기는 둘 다 남는다. `head` 를 비교하는 방법은 같은 이력 전체가 단위다.
     */
    readonly head: number;

    /**
     * 이 `History` 의 마지막 `run` 이나 가장 바깥 `transaction` 이 만든 버전. 버전을 만들지 않았으면 null 이다.
     * 기록하는 테이블을 바꾸지 않았거나, 값이 그대로인 수정이었거나, 던졌을 때(잘못된 옵션으로 거부된 것도 포함) 버전이 생기지 않는다.
     * 다른 연결의 쓰기는 이 값을 바꾸지 않는다. 사용자마다 자기가 만든 버전을 기억해 둘 때 쓴다(`revert`).
     * `transaction` 의 `fn` 안에서는 아직 그 앞의 쓰기의 값이다.
     */
    readonly lastWrite: number | null;

    /**
     * 쓰기 문장 하나를 실행하고 버전 하나로 기록한다. `transaction` 안에서는 그 버전에 포함된다.
     * 기록하는 테이블을 바꾸지 않았으면 버전이 생기지 않는다.
     * 현재 위치에 이미 다음 버전이 있으면 새 가지가 된다.
     *
     * SQL 의 `last_insert_rowid()` 는 라이브러리의 내부 작업이 바꾸지 않는다. 앱의 직전 INSERT 를 그대로 가리킨다.
     * SQL 의 `changes()` 와 `total_changes()` 는 보존하지 않는다. `run` 이 끝난 뒤에는 라이브러리의 마지막 내부 문장을
     * 가리킨다. 바뀐 행 수는 돌려준 `RunResult.changes` 로 읽는다. `transaction` 안에서 문장 사이에 읽는 `changes()` 는 정확하다.
     *
     * `params` 의 값은 문장을 실행하는 도중에 읽힌다. 값을 읽을 때 실행되는 코드(getter)가 같은 연결에 쓰면 안 된다.
     * 그 쓰기가 이 문장의 `RunResult.changes` 에 섞일 수 있다. 값은 먼저 구해서 넘긴다.
     */
    run(sql: string, params?: readonly unknown[], options?: WriteOptions): RunResult;

    /**
     * 조회한다. 값은 반드시 `params` 로 넘긴다. 문자열에 이어 붙이면 SQL 삽입에 노출된다.
     * 쓰기 문장(`INSERT ... RETURNING` 등)은 `transaction` 안에서만 쓴다. 밖에서 쓰면 변경은 기록되지만
     * 버전이 바로 생기지 않고, 다음 쓰기나 이동 때 `external` 버전으로 묶인다.
     */
    get<T = Row>(sql: string, params?: readonly unknown[]): T | undefined;
    all<T = Row>(sql: string, params?: readonly unknown[]): T[];

    /**
     * `fn` 안에서 추적 대상 테이블에 생긴 변경을 버전 하나로 묶는다. `fn` 이 던지면 모두 되돌리고 버전도 생기지 않는다.
     * 안에서 다시 부르면 바깥 것에 포함되고, 안쪽의 `label` 은 무시한다.
     * `options.base` 를 주면 `fn` 이 끝난 뒤에 겹치는 변경이 있는지 검사하고, 있으면 `ConflictError` 를 던지며 모두 되돌린다.
     *
     * `fn` 안에서 `COMMIT`, `ROLLBACK`, `END` 를 실행하면 안 된다. 그 뒤의 문장이 트랜잭션 밖에서 바로 커밋된다.
     * `INSERT OR ROLLBACK` 이나 `RAISE(ROLLBACK)` 처럼 SQLite 가 트랜잭션 전체를 되돌리는 오류가 나면, `fn` 이 그 오류를
     * 잡아도 그 뒤의 모든 문장이 `HistoryError` 로 실패하고 `transaction` 도 던진다.
     * @throws {HistoryError} `fn` 이 Promise 를 돌려줄 때. `fn` 은 동기여야 한다.
     * @throws {HistoryError} SQLite 가 도중에 트랜잭션을 되돌렸을 때.
     */
    transaction<T>(fn: () => T, options?: WriteOptions): T;

    /**
     * 버전 목록. id 순서다. 라이브러리 밖에서 한 쓰기는 다음 쓰기나 이동 때 버전이 된다.
     * `transaction` 안에서 부르면, 그 `transaction` 이 기록하는 테이블을 이미 바꿨을 때만 그 버전이 들어 있다.
     * `options` 가 없으면 이 네임스페이스의 모든 버전을 읽는다. 버전이 많은 파일에서 목록을 보여 줄 때는 `last` 로 범위를 정한다.
     * 한 시점의 목록을 돌려준다. 읽는 도중에 다른 연결이 압축해도 그 전이나 그 뒤의 목록 중 하나다.
     * @throws {HistoryError} `pathTo` 의 버전이 없을 때, `options` 의 값이 0 이상의 정수가 아닐 때
     */
    versions(options?: VersionsOptions): Version[];

    /**
     * 버전 하나가 바꾼 내용. 행을 바꾼 연산마다 원소 하나이고, 기록된 순서다. 한 버전에서 같은 행을 여러 번 바꿨으면 같은 `key` 가 여러 번 나온다.
     * 합친 버전은 행마다 합친 결과 하나만 있고 순서에 뜻이 없다.
     * 값은 드라이버가 테이블에서 읽어 주는 것과 같은 방식으로 온다. 0 은 처음 상태여서 빈 목록이다.
     * `transaction` 안에서 그 `transaction` 이 만드는 버전(`head`)을 넘기면 지금까지 한 변경을 돌려준다.
     * @throws {HistoryError} 버전이 없거나 마지막 마이그레이션보다 앞일 때. 그 버전들의 기록은 그때의 스키마로 적혀 있다.
     */
    changes(version: number): Change[];

    /**
     * 현재 위치를 옮기지 않고 `version` 의 내용을 읽는다. `fn` 안에서 `get`, `all` 이 그 버전의 내용을 돌려주고 `head` 는 `version` 이다.
     * 다른 연결에는 아무것도 보이지 않고, 파일도 바뀌지 않는다.
     *
     * 쓰기 트랜잭션 안에서 그 버전으로 이동한 뒤에 `fn` 을 실행하고, 끝나면 커밋하지 않고 되돌린다. 그래서 `fn` 이 도는 동안
     * 쓰기 잠금을 잡는다. 다른 연결의 쓰기는 그동안 기다리고, 읽기만 하는 연결(`query_only`)에서는 쓸 수 없다.
     * 걸리는 시간은 현재 위치에서 `version` 까지 거치는 버전의 변경 수에 비례한다.
     * WAL 모드가 아닌 파일에서는 이동하는 양이 클 때 다른 연결의 읽기도 기다릴 수 있다.
     * 라이브러리 밖에서 한 쓰기가 아직 버전으로 묶이지 않았으면, 그것도 되돌려서 보여 주고 버전으로 만들지는 않는다.
     *
     * 기록하지 않는 테이블은 지금 내용 그대로 보인다. `replayTrigger` 로 등록한 트리거가 맞추는 테이블(검색 색인 등)은
     * 이동을 따라가서 그 버전에 맞는 내용으로 보이고, `fn` 이 끝나면 함께 되돌아간다. 외래 키 검사는 하지 않는다.
     * `fn` 안에서는 `get`, `all`, `head`, `versions`, `changes`, `savePoints` 만 쓴다. 나머지는 `HistoryError` 다.
     * `fn` 안에서 `get`, `all` 로 실행한 쓰기 문장은 함께 되돌려진다. `COMMIT`, `ROLLBACK`, `END` 를 실행하면 안 된다.
     * @throws {HistoryError} `goto` 와 같다. `fn` 이 Promise 를 돌려줄 때도 던진다.
     */
    view<T>(version: number, fn: () => T): T;

    /**
     * 부모 버전으로 돌아간다. 그 버전을 다른 연결이 썼어도 되돌린다.
     *
     * 이동(`undo`, `redo`, `goto`)은 현재 네임스페이스의 기록만 적용한다. 연결의 `foreign_keys` 가 켜져 있으면, 기록하지 않는 테이블과
     * 외래 키로 이어진 행을 지우거나 되살려서 제약을 어기게 되는 이동은 거부한다. 외래 키의 연쇄 동작은 이동 중에 실행되지 않는다.
     * 항상 함께 이동하는 테이블끼리의 외래 키는 검사하지 않는다. 이동은 그 버전의 내용을 그대로 되살리므로, 외래 키를 끈 연결이
     * 제약을 어긴 채로 커밋한 버전으로 가면 그 위반도 다시 나타난다.
     * @returns 더 돌아갈 수 없으면(처음 상태이거나 마이그레이션 버전) false
     * @throws {HistoryError} 기록과 테이블이 어긋났거나, 이동이 외래 키 제약을 어길 때. 실패하면 아무것도 바뀌지 않는다.
     */
    undo(): boolean;
    /**
     * 되돌린 것을 다시 실행한다. 갈림길에서는 마지막으로 되돌리며 떠나온 가지로 가고, 그 뒤에 새 가지를 썼으면 새 가지로 간다.
     * @returns 다음 버전이 없으면 false
     */
    redo(): boolean;
    /**
     * 지정한 버전으로 이동한다. 다른 가지의 버전도 된다. 0 은 처음 상태다.
     * @throws {HistoryError} 버전이 없거나, 마지막 마이그레이션보다 앞의 버전이거나, 기록과 테이블이 어긋났거나,
     *         이동이 외래 키 제약을 어길 때.
     *         실패하면 아무것도 바뀌지 않는다.
     */
    goto(version: number): void;

    /**
     * 버전 하나가 한 변경만 취소한다. 그 버전의 변경을 거꾸로 적용해서 현재 위치 위에 새 버전으로 기록한다.
     * 그 뒤의 버전들이 한 변경은 그대로 남는다. 취소한 것을 되살리려면 돌려받은 버전을 다시 취소한다.
     *
     * 라이브러리는 버전이 누구의 것인지 모른다. 여러 사용자가 한 문서를 고칠 때 '내 편집만 되돌리기' 를 만들려면,
     * 앱이 사용자마다 쓰기 직후의 `lastWrite` 를 기억해 두었다가 넘긴다(`head` 는 다른 연결이 쓴 버전일 수 있다).
     * 어떤 버전을 얼마나 오래 취소할 수 있게 둘지도 앱이 압축의 `olderThan` 으로 정한다.
     *
     * 그 버전 뒤에 온 버전이 같은 곳을 바꿨으면 취소하지 않는다. 같은 곳의 뜻은 `WriteOptions.base` 와 같다.
     * 연결의 `foreign_keys` 가 켜져 있으면, 취소한 결과가 외래 키 제약을 어길 때도 취소하지 않는다.
     * 기록하는 테이블에 걸린 사용자 트리거는 이동과 같게 실행하지 않는다(`replayTrigger` 로 등록한 것은 실행한다).
     * UNIQUE 나 CHECK 제약에 걸리면 SQLite 의 오류가 그대로 나온다. 어느 경우든 실패하면 아무것도 바뀌지 않는다.
     *
     * 제약에 `ON CONFLICT REPLACE` 가 붙은 테이블에서, 취소하는 문장이 뒤의 버전이 넣은 다른 행을 지우게 되면 취소하지 않는다.
     *
     * 압축이 합친 버전(`Version.merged`)은 취소하지 않는다. 압축은 번호를 남긴 채로 앞의 버전들을 그 버전에 합치므로,
     * 그 번호가 쓰기 하나를 가리키지 않게 된다. 압축으로 사라진 버전 번호도 넘길 수 없다.
     * @returns 새 버전
     * @throws {ConflictError} 뒤의 버전이 같은 곳을 바꿨거나, 취소하면 외래 키 제약을 어기거나 다른 행이 지워질 때
     * @throws {HistoryError} 버전이 없거나, 합친 버전이거나, 현재 위치의 조상이 아니거나(다른 가지에 있거나 이미 되돌렸다),
     *         마이그레이션이거나 그보다 앞일 때
     */
    revert(version: number, options?: RevertOptions): number;

    /**
     * 지금 버전에 이름을 붙인다. 이름 붙인 버전은 압축해도 사라지지 않는다. 번호와 내용이 남는다.
     * 그 버전이 앞의 버전들을 흡수할 수는 있다(`Version.merged`).
     * 이름은 부르는 때의 현재 위치에 붙는다. 다른 연결이 쓰는 파일에서는 자기가 방금 쓴 버전이 아닐 수 있다.
     * 이름과 `label` 에 든 짝이 없는 대리 문자(문자열을 4바이트 문자의 중간에서 자르면 생긴다)는 U+FFFD 로 바꿔서 저장한다.
     * 돌려주는 `name` 은 저장된 이름이다.
     */
    savePoint(name: string): SavePoint;
    savePoints(): SavePoint[];
    removeSavePoint(id: number): void;

    /**
     * 이어진 버전을 합쳐 기록을 줄인다. 남은 버전에서 읽는 행의 값과 타입은 압축 전과 같다.
     * 현재 위치, 갈림길, 이름 붙인 버전, 마이그레이션 버전은 사라지지 않는다.
     * 남은 버전은 번호가 같아도 앞의 버전들을 흡수했을 수 있다(`Version.merged`).
     *
     * 사라진 버전의 번호는 그 뒤로 `goto`, `view`, `revert`, `base` 에 쓸 수 없다. 어떤 버전을 남길지는 앱이 `olderThan` 과
     * 저장점으로 정한다. `olderThan` 보다 최근인 버전은 사라지지도 않고 합쳐지지도 않는다. 저장점에는 주인이 없다. 어느 연결이든 지울 수 있으므로, 사용자를 구별하려면 앱이 이름에 넣거나
     * 자기 테이블에 적는다.
     * @returns 사라진 버전 수
     * @throws {HistoryError} `maxChanges` 가 1 이상의 정수가 아닐 때
     */
    compress(level: CompressLevel, options?: CompressOptions): number;

    close(): void;
}

/** 라이브러리가 스스로 찾아낸 문제. SQL 오류는 이 타입이 아니다. */
export class HistoryError extends Error {
    override name = 'HistoryError';
}

/**
 * 다른 버전이 같은 곳을 바꿔서 거부한 쓰기(`WriteOptions.base`)나 취소(`revert`). 아무것도 바뀌지 않았다.
 * 앱은 내용을 다시 읽어서 사용자에게 보여 주거나 다시 시도한다.
 */
export class ConflictError extends HistoryError {
    override name = 'ConflictError';
    /**
     * @param version 같은 곳을 바꾼 버전. 근거로 삼은 버전이 없어서 거부했으면 null 이다.
     *        어느 행의 어느 열이 겹쳤는지는 알려 주지 않는다. 필요하면 거부된 직후에 `changes(version)` 으로 읽는다.
     *        그 뒤의 압축이 그 버전을 합치면 알아낼 수 없다.
     * @param table 겹친 테이블. 위와 같은 경우에 null 이다.
     */
    constructor(message: string, readonly version: number | null, readonly table: string | null) {
        super(message);
    }
}
