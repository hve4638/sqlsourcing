# adv-06: SQLite 가 끝낸 트랜잭션 뒤의 쓰기가 되돌려지지 않는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'SQLite 가 도중에 트랜잭션을 되돌리면 그 뒤의 문장을 거부한다', _moved-tests/migrate.test.ts 의 '마이그레이션 도중에 SQLite 가 트랜잭션을 되돌리면 그 뒤의 문장을 거부한다' |

## 지적

`transaction` 의 함수가 `INSERT OR ROLLBACK` 의 중복 키 오류를 잡고, 대신 UPDATE 를 한 뒤에 마지막에 오류를 던진다. 다른 연결에서 보면 `head` 는 그대로인데 그 UPDATE 가 남아 있다.

## 원인

`INSERT OR ROLLBACK`, `RAISE(ROLLBACK)`, 디스크 가득 참 같은 오류는 문장만이 아니라 트랜잭션 전체를 끝낸다. 그 뒤의 문장은 트랜잭션 밖에서 하나씩 바로 커밋된다. 라이브러리는 트랜잭션이 끝난 것을 몰랐고, 마지막의 `ROLLBACK` 은 되돌릴 것이 없어서 실패했다. 마이그레이션에도 같은 문제가 있었다. 오류를 삼킨 뒤에 실행한 `CREATE TABLE` 이 남았다.

## 수정

`openHistory` 가 연결을 감싼다(`src/sql.ts` 의 `guarded`). 트랜잭션 안에서 문장이 실패하면 `BEGIN` 을 실행해 본다. `BEGIN` 은 트랜잭션 안에서만 실패하므로, 성공하면 SQLite 가 트랜잭션을 끝낸 것이다. 그때부터 그 트랜잭션이 끝날 때까지 모든 문장을 `HistoryError` 로 거부한다. `transaction`, 마이그레이션, 이동에 똑같이 적용된다. 보통의 제약 오류처럼 문장만 실패하는 경우는 전처럼 잡고 계속할 수 있다. 쓰기 속도는 측정에서 차이가 없었다.

## 남은 것

앱이 함수 안에서 `COMMIT`, `ROLLBACK`, `END` 를 직접 실행하면 실패하는 문장이 없어서 감지하지 못한다. `transaction` 의 계약에 금지로 적었다.
