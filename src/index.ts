import type { Driver, History, OpenOptions } from './types';
import { guarded, keepRowid } from './sql';
import { install, refreshTriggers } from './schema';
import { migrate } from './migrate';
import { HistoryDb } from './history';

export type * from './types';
export { ConflictError, HistoryError } from './types';
export { bunSqlite, nodeSqlite, betterSqlite3 } from './drivers';
export type { PreparingDatabase } from './drivers';

/**
 * 연결에 기록 기능을 붙인다. 처음 여는 DB 에는 `_h_` 테이블을 만들고, 아직 적용하지 않은 마이그레이션을 적용한다.
 * 기본 이력을 돌려준다. 이름이 있는 이력은 `scope(name)`으로 고른다.
 * 형식 1과 2는 열 때 3으로 올린다. 이전 라이브러리로는 다시 열 수 없다.
 * 예전 판의 라이브러리가 만든 기록 트리거가 남아 있으면 이 판의 정의로 다시 만든다.
 *
 * 연결의 `recursive_triggers` 를 켠다. `INSERT OR REPLACE` 가 지우는 행도 기록하려면 필요하다.
 * `foreign_keys` 는 건드리지 않는다. 드라이버마다 기본값이 달라서 앱이 직접 정해야 한다.
 *
 * 연결의 `last_insert_rowid()` 는 부르기 전의 값 그대로다. 마이그레이션이 한 INSERT 도 이 값을 바꾸지 않는다.
 *
 * 설치, 마이그레이션, 트리거 갱신 중에 할 일이 있을 때만 쓰기 잠금을 잡는다. 이미 최신인 파일은 읽기만 하고 연다.
 * 그래서 다른 연결이 쓰는 중에도 열린다. 할 일이 있는데 다른 연결이 쓰는 중이면 SQLite 의 SQLITE_BUSY 오류가 그대로 나온다.
 * 읽기만 하는 연결(`PRAGMA query_only = ON`)도 최신인 파일은 연다. 그 연결에서는 `get`, `all`, `head`, `versions`, `changes`,
 * `savePoints` 만 쓸 수 있다. `transaction` 은 쓰기 잠금을 잡으므로 읽기만 해도 SQLite 의 오류로 실패한다.
 *
 * 넘긴 연결을 라이브러리 밖에서 직접 쓰면 안 된다. 직접 쓴 변경도 기록되지만 소속마다 한 단계씩 되돌릴 수 없는 버전 하나로 묶인다.
 *
 * @throws {HistoryError} DB 가 더 새로운 라이브러리나 더 많은 마이그레이션으로 쓰였을 때, 마이그레이션이 실패했을 때
 */
export function openHistory(connection: Driver, options: OpenOptions = {}): History {
    const driver = guarded(connection);
    driver.exec('PRAGMA recursive_triggers = ON');
    // 여는 동안 한 INSERT(설치, 마이그레이션, 버전 행)가 앱의 last_insert_rowid() 를 바꾸지 않게 한다.
    keepRowid(driver, () => {
        install(driver);
        migrate(driver, options.migrations ?? []);
        refreshTriggers(driver);
    });
    return new HistoryDb(driver);
}
