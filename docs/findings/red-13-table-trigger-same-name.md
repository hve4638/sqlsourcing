# red-13: 테이블과 이름이 같은 트리거가 있으면 track 이 실패한다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/table-trigger-name.test.ts |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '테이블과 이름이 같은 트리거가 있어도 기록한다' |

## 지적

`audit` 이라는 트리거를 만든 뒤에 `audit` 테이블을 만들고 `m.track('audit')` 하면 "일반 테이블이 아니라서 기록할 수 없다"로 실패한다.

## 원인

SQLite 에서 트리거와 테이블은 이름 공간이 달라서 같은 이름을 쓸 수 있다. `sqlite_master` 를 이름으로만 조회해서 트리거의 행이 먼저 읽혔다.

## 수정

조회에 `type IN ('table', 'view')` 조건을 넣었다(`src/schema.ts` 의 `inspect`).
