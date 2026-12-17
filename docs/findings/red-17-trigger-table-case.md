# red-17: 트리거가 ON DOCS 로 적혀 있으면 이동 중에 떼어지지 않는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/trigger-table-case.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '테이블과 트리거 이름의 대소문자가 달라도 같은 것으로 본다' |

## 지적

테이블 이름은 `docs` 이고 감사 트리거는 `AFTER INSERT ON DOCS` 로 만들었다. `redo()` 가 `UNIQUE constraint failed: audit.id` 로 실패한다.

## 원인

`sqlite_master.tbl_name` 에는 트리거를 만든 문장의 표기(`DOCS`)가 남는다. 이동할 때 떼어 낼 사용자 트리거를 대소문자를 가려서 찾았기 때문에 이 트리거가 빠졌고, 이동 중에 다시 실행되었다.

## 수정

`tbl_name` 을 `COLLATE NOCASE` 로 비교한다. `track`, `untrack`, `replayTrigger` 도 이름을 대소문자를 가리지 않고 찾아서 스키마에 적힌 표기로 저장한다(`src/schema.ts`, `src/move.ts`, `src/migrate.ts`).
