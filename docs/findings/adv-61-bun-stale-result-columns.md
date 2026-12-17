# adv-61: bun 에서 열이 추가된 뒤에도 SELECT * 가 예전 열만 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-migration.test.ts 의 'an open reader sees a column added by another connection in its next SELECT *' |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '열을 추가한 뒤에 같은 SELECT * 를 다시 실행하면 새 열이 보인다' |

## 지적

연결 A 가 `SELECT * FROM docs` 로 body 를 읽는다. 연결 B 가 마이그레이션으로 title 열을 추가하고 커밋한다. A 의 `SELECT title` 은 바로 새 열을 읽고 B 의 `SELECT *` 도 두 열을 돌려주는데, A 가 같은 `SELECT *` 를 다시 실행하면 `bun:sqlite`(1.3.10)에서 오류 없이 body 만 돌아온다. `node:sqlite` 와 `better-sqlite3` 는 두 열을 돌려준다.

## 원인

`bun:sqlite` 의 문장 객체는 처음 실행할 때 읽은 결과 열 목록을 계속 쓴다. SQLite 는 스키마가 바뀌면 문장을 다시 컴파일해서 값은 새 열까지 내놓지만, bun 은 예전 목록의 열만 행에 담는다. 어댑터는 문장을 캐시에 두고 다시 쓰므로 그 문장이 계속 쓰였다. 확인해 보니 같은 연결에서 `ALTER TABLE` 을 한 경우에도 같았다. 라이브러리의 마이그레이션이 열을 추가한 뒤에 그 연결의 `SELECT *` 가 예전 열만 돌려줬다.

## 수정

`bunSqlite` 어댑터가 `*` 가 있는 문장으로 행을 읽을 때는 캐시를 쓰지 않고 새로 준비하고, 읽은 뒤에 닫는다(`src/drivers.ts`). 결과 열의 수가 스키마에 따라 달라지는 것은 `*` 가 있는 문장뿐이다. `count(*)` 처럼 괄호 안에 `*` 만 있는 것은 열 목록이 아니어서 캐시를 쓴다. `run` 은 행을 돌려주지 않으므로 그대로 캐시를 쓴다. 나머지 두 어댑터는 바꾸지 않았다.

## 남은 것

bun 의 메모리 DB 에서 `SELECT *` 한 번이 0.9 µs 에서 5 µs 가 됐다. 열을 적은 문장과 쓰기는 그대로다(쓰기 34 µs). 캐시를 쓰면서 실행 전에 `PRAGMA schema_version` 을 비교하는 방법은 더 빠르지만(메모리 DB 에서 0.2 µs, WAL 파일에서 2.8 µs 추가), 비교와 실행 사이에 스키마가 바뀌면 한 번은 예전 열을 돌려줘서 쓰지 않았다. `*` 로 가려내는 방법은 열 수가 그대로인 변경을 놓쳤다. adv-62 에서 앱의 조회 전체를 새로 준비하는 방식으로 바꿨다.
