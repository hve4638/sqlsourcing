# adv-69: 행을 바꾸지 않은 문장의 run 이 앞선 문장의 changes 를 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/changes.test.ts 의 'an index that already exists reports zero changes after a migration insert' |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '행을 바꾸지 않는 문장의 run 은 changes 가 0 이다' |

## 지적

마이그레이션에서 2행을 INSERT 한 뒤에, 이미 있는 색인에 `CREATE INDEX IF NOT EXISTS` 를 `m.run` 으로 실행한다. 아무 일도 하지 않는 문장인데 돌려준 `changes` 가 `node:sqlite` 와 `bun:sqlite` 에서 2 다. `better-sqlite3` 는 0 이다. `RunResult.changes` 의 주석은 문장이 직접 바꾼 행 수라고 적혀 있다. 데이터와 버전에는 영향이 없다.

## 원인

SQLite 의 `changes()` 는 INSERT, UPDATE, DELETE 가 끝날 때만 바뀐다. 다른 문장을 실행한 뒤에는 앞선 문장의 값이 그대로 있다. `node:sqlite` 는 그 값을 그대로 돌려주고, bun 어댑터도 `SELECT changes()` 로 같은 값을 읽었다. `better-sqlite3` 는 `total_changes()` 가 달라지지 않았으면 0 을 준다.

## 수정

어댑터가 문장의 첫 낱말을 본다(`src/drivers.ts` 의 `preparing`). INSERT, UPDATE, DELETE, REPLACE 면 전처럼 값을 읽는다. 그 밖의 문장은 실행 앞뒤의 `total_changes()` 를 비교해서, 달라졌을 때만 값을 읽고 그대로면 0 을 준다. `WITH ... INSERT` 처럼 첫 낱말만으로는 알 수 없는 문장이 이 길에서 맞게 처리된다. 첫 낱말은 문장을 준비할 때 한 번 판단해서 캐시에 함께 둔다. 세 드라이버에 15가지 문장(DDL, PRAGMA, SELECT, WITH, `CREATE TABLE AS`, VACUUM 등)을 실행해서 값이 모두 같은 것을 확인했다. `Driver.run` 의 계약 주석에 이 조건을 적었다.

## 남은 것

`last_insert_rowid()` 를 지키는 장치가 쓰기마다 `CREATE TEMP TABLE IF NOT EXISTS` 를 실행했는데(adv-60), 그 문장이 새 비교를 거치면 쓰기마다 조회가 둘 는다. 지우는 문장을 먼저 실행하고 실패할 때만 테이블을 만들게 바꿨다(`src/sql.ts` 의 `keepRowid`). 쓰기 한 번의 시간은 전과 같다(node 38 µs, bun 34 µs). `lastInsertRowid` 는 드라이버가 준 값 그대로여서, INSERT 가 아닌 문장 뒤에는 앞선 INSERT 의 값이다.
