# adv-08: 같은 이름의 TEMP 테이블이 있는 연결에서 되돌리면 TEMP 테이블이 바뀐다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/temporary-table-replay.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '같은 이름의 TEMP 테이블이 있는 연결에서도 파일의 테이블을 옮긴다' |

## 지적

A 가 `main.docs` 의 본문을 고친다. B 의 연결에는 같은 이름의 `temp.docs` 가 있다. B 에서 `undo()` 하면 성공으로 돌아오고 `head` 도 내려간다. 그런데 `main.docs` 는 그대로이고 `temp.docs` 의 내용이 바뀐다. 오류는 없다.

## 원인

라이브러리의 문장이 테이블 이름에 스키마 이름을 붙이지 않았다. SQLite 는 스키마 이름이 없으면 연결의 TEMP 테이블을 먼저 찾는다.

## 수정

같은 원인이 세 군데에 있어서 모두 고쳤다. 이동의 쓰기 문장이 `main.테이블` 을 가리킨다(`src/sql.ts` 의 `table`, `src/move.ts`). 트리거를 다시 만드는 문장은 `CREATE TRIGGER main.이름` 으로 실행한다. `sqlite_master` 는 정의를 스키마 이름 없이 저장하므로, 그대로 실행하면 기록 트리거와 사용자 트리거가 TEMP 테이블에 걸렸다(`src/sql.ts` 의 `mainTrigger`, `src/schema.ts`). `track` 이 열을 읽는 `pragma_table_xinfo` 에는 `'main'` 인자를 넣었다.

## 남은 것

`_h_` 테이블에는 스키마 이름을 붙이지 않았다. `_h_` 로 시작하는 TEMP 테이블은 만들면 안 된다. 앱의 SQL 이 스키마 이름 없이 쓰면 TEMP 테이블에 쓰고 그 쓰기는 기록되지 않는다. 이것은 SQL 의 뜻 그대로다.
