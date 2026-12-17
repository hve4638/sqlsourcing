# adv-60: 읽기만 하는 연결(query_only)로는 최신인 파일도 열리지 않는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts 의 'opening a current file changes no rows on the reader (query_only=%s)' |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '읽기만 하는 연결(query_only)로 최신인 파일을 열고 읽을 수 있다', '되돌아간 transaction 안에서 처음 되돌린 last_insert_rowid() 도 그 뒤에 계속 지켜진다' |

## 지적

최신인 파일에 새 연결을 열고 `PRAGMA query_only = ON` 을 실행한다. SELECT 는 문서를 정상으로 읽는다. 같은 연결로 `openHistory` 를 부르면 SQLITE_READONLY 로 실패한다. 쓰는 연결도, 적용할 마이그레이션도 없다. `query_only` 를 켜지 않은 연결에서는 `openHistory` 앞뒤로 `total_changes()` 가 0 에서 1 이 된다. 세 드라이버가 같다.

## 원인

`last_insert_rowid()` 를 보존하는 장치가 원인이다. `openHistory` 는 그 장치가 쓰는 TEMP 테이블을 항상 만들었고, 내부 작업이 끝나면 값이 바뀌었는지 보지 않고 TEMP 테이블에 한 행을 넣었다. `query_only` 는 TEMP 테이블에 쓰는 것도 막는다. TEMP 에 넣은 행은 `total_changes()` 에 잡힌다.

## 수정

값이 그대로면 아무것도 쓰지 않는다(`src/sql.ts` 의 `keepRowid`). 내부 작업 뒤에 `last_insert_rowid()` 를 다시 읽어서 처음 값과 다를 때만 TEMP 테이블에 행을 넣는다. TEMP 테이블도 그때 만든다(`CREATE TEMP TABLE IF NOT EXISTS`). 연결을 열 때 만들던 `prepareRowid` 는 없앴다. 테이블을 한 번 만들었다고 기억해 두지는 않는다. 앱의 `transaction` 안에서 처음 만들면 그 트랜잭션이 되돌아갈 때 테이블도 사라지기 때문이다. 쓰기 한 번의 시간은 메모리 DB 에서 37~41 µs 로, 측정마다 흔들리는 폭 안이다.

## 남은 것

읽기만 하는 연결에서는 `get`, `all`, `head`, `versions`, `savePoints` 만 쓸 수 있다. `transaction` 은 `BEGIN IMMEDIATE` 로 쓰기 잠금을 잡으므로 읽기만 해도 SQLite 의 오류로 실패한다. `head` 와 내용을 한 스냅샷에서 함께 읽으려면 쓸 수 있는 연결이 필요하다. 이것은 `openHistory` 의 계약 주석에 적었다.
