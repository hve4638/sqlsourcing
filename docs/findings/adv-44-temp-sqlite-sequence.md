# adv-44: AUTOINCREMENT TEMP 테이블이 있으면 transaction 안의 head 가 틀린다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/temporary-table-replay.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'transaction 안에서 앱의 SQL 이 읽는 changes() 는 직전의 앱 문장을 가리킨다' |

## 지적

쓰는 연결에 `CREATE TEMP TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, ...)` 가 있다. `transaction` 안에서 문서를 쓴 직후에 읽은 `head` 는 1 이고 `versions()` 의 id 는 `[1, 1]` 이다. 커밋한 뒤에 다른 연결에서 읽으면 `head` 는 2 이고 id 는 `[1, 2]` 다. 본문은 정상으로 커밋되었다.

## 원인

adv-43 에서 `transaction` 안의 `head` 가 끝날 때 만들 버전의 번호를 `sqlite_sequence` 에서 미리 읽게 했다. 스키마 이름을 붙이지 않았다. AUTOINCREMENT 를 쓰는 TEMP 테이블이 있으면 `temp.sqlite_sequence` 가 생기고, SQLite 는 스키마 이름이 없는 이름을 TEMP 쪽에서 먼저 찾는다. 거기에는 `_h_versions` 의 행이 없어서 번호를 1 로 읽었다. adv-08 과 같은 종류의 문제다.

## 수정

`main.sqlite_sequence` 로 읽는다(`src/versions.ts` 의 `nextVersion`).
