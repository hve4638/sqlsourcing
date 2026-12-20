// 스키마 변경. DDL 은 기록하지 않고 여기서만 한다.

import type { Driver, Migration, MigrationContext, Row } from './types';
import { HistoryError } from './types';
import { appReads, atomic, sync, withoutForeignKeys } from './sql';
import { dropTriggers, syncTriggers, track, untrack } from './schema';
import { absorbAll, advanceFloors, getMeta, setMeta } from './versions';

/** 아직 적용하지 않은 마이그레이션을 순서대로 적용한다. 하나가 실패하면 그 하나만 되돌리고 던진다. */
export function migrate(d: Driver, migrations: readonly Migration[]): void {
    for (;;) {
        const applied = Number(getMeta(d, 'schema'));
        // 값을 읽지 못하면 아래의 비교가 모두 거짓이 되어 이 반복이 끝나지 않는다.
        if (!Number.isInteger(applied)) throw new HistoryError('_h_meta 에서 적용한 마이그레이션 수를 읽지 못했다.');
        if (applied > migrations.length) {
            throw new HistoryError(`이 DB 에는 마이그레이션 ${applied}개가 적용되어 있는데 목록에는 ${migrations.length}개뿐이다. 더 새로운 프로그램이 쓴 DB 다.`);
        }
        if (applied === migrations.length) return;
        // WHY: 테이블을 새로 만들어 옮기는 식의 변경은 외래 키 검사가 켜져 있으면 할 수 없다.
        //      SQLite 문서의 절차대로 끄고 실행한 뒤 끝에 한 번 검사한다.
        withoutForeignKeys(d, (wasOn) => atomic(d, () => {
            // WHY: 위에서 읽은 뒤에 같은 파일을 연 다른 연결이 이 단계를 먼저 적용했을 수 있다.
            //      쓰기 잠금을 잡은 뒤에 다시 읽고, 달라졌으면 적용하지 않고 처음부터 다시 판단한다.
            if (Number(getMeta(d, 'schema')) !== applied) return;
            absorbAll(d);
            // WHY: 기록 트리거가 열을 가리키고 있으면 그 열을 지우거나 이름을 바꾸는 ALTER TABLE 이 실패한다.
            dropTriggers(d);
            // WHY: 비동기 함수는 던진 뒤에도 await 다음 줄을 나중에 실행한다. 그때는 트랜잭션이 이미 되돌아간 뒤라서,
            //      도구가 살아 있으면 그 DDL 이 트랜잭션 밖에서 실행된다. 함수가 돌아오면 도구를 못 쓰게 막는다.
            let running = true;
            try {
                sync(migrations[applied]!(context(d, () => {
                    if (!running) throw new HistoryError('마이그레이션 함수가 끝난 뒤에는 그 도구를 쓸 수 없다.');
                })), '마이그레이션');
            }
            finally { running = false; }
            syncTriggers(d);
            if (wasOn && d.all('PRAGMA foreign_key_check').length > 0) throw new HistoryError(`마이그레이션 ${applied + 1} 이 외래 키 제약을 어기는 행을 남겼다.`);
            // 이 버전보다 앞의 기록은 예전 스키마로 적혀 있다. 그래서 이 버전이 이동과 압축의 경계가 된다.
            advanceFloors(d);
            setMeta(d, 'schema', String(applied + 1));
        }));
    }
}

/** `guard` 는 도구를 쓸 때마다 부른다. 마이그레이션 함수가 끝난 뒤의 호출을 막는다. */
function context(d: Driver, guard: () => void): MigrationContext {
    const reads = appReads(d);
    return {
        exec: (sql) => { guard(); d.exec(sql); },
        run: (sql, params) => { guard(); return d.run(sql, params); },
        get: <T = Row>(sql: string, params?: readonly unknown[]) => { guard(); return reads.get(sql, params) as T | undefined; },
        all: <T = Row>(sql: string, params?: readonly unknown[]) => { guard(); return reads.all(sql, params) as T[]; },
        track: (table, grades = {}) => { guard(); track(d, table, grades); },
        trackScoped: (table, rule, grades = {}) => {
            guard();
            if (!rule || ('name' in rule) === ('column' in rule)) throw new HistoryError('name 과 column 중 하나를 지정해야 한다.');
            track(d, table, grades, rule);
        },
        untrack: (table) => { guard(); untrack(d, table); },
        replayTrigger: (name) => {
            guard();
            const found = d.get(`SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND name = ? COLLATE NOCASE`, [name]) as { name: string } | undefined;
            if (!found) throw new HistoryError(`트리거 ${name} 이 없다.`);
            // 스키마에 적힌 표기로 저장한다. 이동할 때 이 이름을 sqlite_master 의 이름과 그대로 비교한다.
            d.run('INSERT OR IGNORE INTO _h_replay_triggers VALUES (?)', [found.name]);
        },
    };
}
