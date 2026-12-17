# adv-47: run 이 돌려준 lastInsertRowid 가 2^53 보다 큰 값에서 정확하지 않다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고치지 않고 계약으로 정함 |
| 보고자의 재현 테스트 | src/last-insert-id.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '라이브러리의 내부 작업은 last_insert_rowid() 를 바꾸지 않는다' (계약을 고정하는 줄을 추가) |

## 지적

id 가 2^53 인 문서가 있는 DB 에 id 없이 새 문서를 넣으면 SQLite 가 9007199254740993 을 준다. `SELECT CAST(last_insert_rowid() AS TEXT)` 는 정확하다. `db.run().lastInsertRowid` 는 9007199254740992 여서, 그 값으로 다시 조회하면 다른 문서가 나온다. 세 드라이버의 기본 설정에서 같다. `better-sqlite3` 에서 `defaultSafeIntegers(true)` 를 켜면 정확한 bigint 가 온다.

## 원인

드라이버의 기본 설정은 정수를 JS 의 number 로 돌려준다. number 는 2^53 보다 큰 정수를 정확히 담지 못한다. 어댑터는 드라이버가 준 값을 그대로 넘긴다.

## 수정

라이브러리는 고치지 않았다. 이 값만 정확하게 바꿔도 앱이 `get` 과 `all` 로 읽는 정수는 여전히 드라이버의 설정을 따른다. 한 값만 다르게 다루면 기본 설정에서 number 였다가 큰 값에서만 bigint 가 되어서, 타입이 값에 따라 달라진다. 정수를 어떤 타입으로 받을지는 드라이버의 설정으로 앱이 정한다. `RunResult.lastInsertRowid` 의 계약에 적었다. 라이브러리가 안에서 쓰는 값은 이 문제가 없다. `last_insert_rowid()` 는 글로 읽어서 보존하고(red-21), 기록의 값은 JS 로 꺼내지 않는다.
