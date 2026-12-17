# adv-62: bun 에서 열 이름이 바뀐 뒤에도 같은 문장이 예전 이름으로 행을 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-migration.test.ts 의 'an open reader sees a column renamed by case in the same explicit SELECT', src/concurrent-document-edit.test.ts 의 'editors agree on version IDs when one requests qualified result column names' |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '열 이름의 표기나 결과 열 이름 설정이 바뀌면 같은 문장의 결과 키도 바뀐다' |

## 지적

열 수는 그대로인데 결과 객체의 키가 달라지는 경우 둘이다. 연결 A 가 `SELECT title FROM docs` 를 실행하고 연결 B 가 마이그레이션으로 title 을 Title 로 바꾸면, 같은 SQL 에 B 는 `{Title}` 을 받고 A 는 계속 `{title}` 을 받는다. 한 연결이 `SELECT body FROM docs` 를 실행한 뒤에 `short_column_names = OFF`, `full_column_names = ON` 을 켜고 같은 문장을 실행하면 키가 `docs.body` 여야 하는데 `body` 다. `bun:sqlite`(1.3.10)에서만 실패한다. 값은 맞다.

## 원인

adv-61 과 같은 원인이다. `bun:sqlite` 의 문장 객체는 처음 실행할 때의 결과 열 목록을 계속 쓴다. adv-61 의 수정은 `*` 가 있는 문장만 새로 준비했는데, 열 이름은 `*` 가 없는 문장에서도 바뀐다.

## 수정

문장의 글로 가려내지 않고, 누가 실행하는 조회인지로 나눴다. `Driver` 에 선택 항목 `fresh` 를 두었다(`src/types.ts`). 준비한 문장을 다시 쓰지 않는 `get`, `all` 이다. `bunSqlite` 가 이것을 내놓고, 라이브러리는 앱이 넘긴 조회 문장(`History.get`, `History.all`, 마이그레이션 도구의 `get`, `all`)을 이것으로 실행한다(`src/sql.ts` 의 `guarded`). 라이브러리 자신의 조회는 `_h_` 테이블과 PRAGMA 를 읽어서 열 이름이 고정되어 있고, 설정에 따라 붙는 `테이블.` 은 이미 떼고 읽는다. 그래서 캐시를 그대로 쓴다. adv-61 에서 넣은 `*` 판별은 없앴다. 나머지 두 어댑터는 `fresh` 를 내놓지 않으므로 전과 같다.

## 남은 것

bun 의 메모리 DB 에서 앱의 조회 한 번이 0.9 µs 에서 4.2 µs 가 됐다. `*` 가 없는 문장도 해당한다. 쓰기는 그대로다(34 µs). 앱이 `Driver` 를 직접 만들면서 문장을 캐시한다면, 그 드라이버가 스키마 변경 뒤에 열 이름을 갱신하는지는 그 구현에 달려 있다.
