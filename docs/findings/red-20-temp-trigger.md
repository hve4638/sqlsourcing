# red-20: TEMP 트리거가 이동 중에 떼어지지 않는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침. 한 가지 경우는 제약으로 남음 |
| 보고자의 재현 테스트 | src/temporary-trigger.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'TEMP 트리거도 이동 중에는 실행하지 않고, TEMP 트리거로 남는다' |

## 지적

연결에만 있는 `TEMP TRIGGER` 가 `docs` 에 INSERT 할 때 `audit` 에도 INSERT 한다. `undo()` 뒤의 `redo()` 가 `audit.id` 중복 오류로 실패한다. TEMP 를 빼면 통과한다.

## 원인

이동할 때 떼어 낼 사용자 트리거를 `main.sqlite_master` 에서만 찾았다. TEMP 트리거는 `temp.sqlite_master` 에 있다.

## 수정

두 곳에서 모두 찾아서 뗀다. SQLite 는 TEMP 트리거의 정의를 `CREATE TRIGGER 이름 ...` 으로 저장하므로, 다시 만들 때 `CREATE TEMP TRIGGER` 로 바꿔서 실행한다(`src/move.ts`).

## 남은 것

SQLite 는 TEMP 트리거를 만든 순서와 상관없이 파일의 트리거보다 먼저 실행한다. 그래서 TEMP 트리거가 자신을 실행시킨 행을 다시 고치면 기록의 순서가 뒤바뀌고, 그 버전을 되돌리려고 하면 0행 `HistoryError` 가 난다. 기록 트리거를 파일에 두는 구조에서는 고칠 방법을 찾지 못했다. TEMP 트리거는 `replayTrigger` 로 등록할 수도 없다. 둘 다 `replayTrigger` 의 계약과 `DESIGN.md` 에 제약으로 적었다.
