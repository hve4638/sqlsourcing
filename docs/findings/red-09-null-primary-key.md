# red-09: 기본 키가 NULL 인 행은 되돌릴 수 없다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/nullable-key.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '기본 키 값이 실수이거나 NULL 인 행은 쓰지 못한다' |

## 지적

`notes(slug TEXT PRIMARY KEY, body TEXT)` 에 `slug` 없이 INSERT 하면 성공하고 버전도 생긴다. `undo()` 는 0행 `HistoryError` 를 던진다.

## 원인

SQLite 는 `INTEGER PRIMARY KEY` 가 아닌 기본 키 열에 NULL 을 허용하고, 여러 행에도 허용한다. 이동은 기본 키로 행을 찾는데 `= NULL` 은 어떤 행과도 맞지 않는다.

## 수정

기록 트리거가 기본 키 값이 NULL 인 행의 쓰기를 `RAISE(ABORT)` 로 거부한다(`src/schema.ts` 의 `badKey`). 쓰기가 실패하므로 버전도 생기지 않는다.

## 남은 것

기록을 시작하기 전부터 있던 NULL 키 행은 고치거나 지울 수 없다. 마이그레이션에서 먼저 정리해야 한다.
