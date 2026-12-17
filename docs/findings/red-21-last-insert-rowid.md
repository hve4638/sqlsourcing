# red-21: 라이브러리의 내부 INSERT 가 last_insert_rowid() 를 바꾼다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/last-insert-id.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '라이브러리의 내부 작업은 last_insert_rowid() 를 바꾸지 않는다' |

## 지적

`run` 으로 `docs(42)` 를 넣는다. 바로 다음 `run` 의 `INSERT INTO refs VALUES (last_insert_rowid())` 가 42 가 아닌 3 을 저장한다.

## 원인

다음 쓰기를 시작할 때 라이브러리가 버전 행을 INSERT 한다. 그 INSERT 가 연결의 `last_insert_rowid()` 를 바꿨다.

## 수정

내부 작업 앞에서 값을 임시 테이블 `_h_rowid` 에 적어 두고, 끝에 그 rowid 로 임시 테이블에 한 행을 넣어서 되돌린다(`src/sql.ts` 의 `keepRowid`). SQLite 에는 이 값을 직접 정하는 SQL 이 없다. 값을 JS 로 꺼내지 않는 이유는 2^53 보다 큰 rowid 가 number 에서 깨지기 때문이다.

## 남은 것

문장마다 버전을 만드는 쓰기 한 번이 약 23µs 에서 약 32µs 로 늘었다. `transaction` 안의 쓰기는 약 8µs 로 그대로다.
