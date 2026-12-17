# red-06: 이름이 l 인 테이블은 되돌릴 수 없다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/table-name.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '이름이 l, b 인 테이블과 열' |

## 지적

`CREATE TABLE L (id INTEGER PRIMARY KEY)` 에 한 행을 넣고 `undo()` 하면 0행 `HistoryError` 가 난다. 테이블 이름이 `lists` 면 통과한다.

## 원인

이동 문장이 `_h_log` 에 별칭 `l` 을 붙였다. SQLite 는 이름의 대소문자를 가리지 않으므로 이 별칭이 대상 테이블 `L` 을 가렸다.

## 수정

별칭을 `_h_l` 로, 임시 보관 테이블의 내부 열을 `_h_src` 로 바꿨다(`src/move.ts`). `_h_` 로 시작하는 이름은 라이브러리가 쓴다고 이미 정해 두었다.
