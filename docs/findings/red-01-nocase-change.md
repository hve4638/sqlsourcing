# red-01: NOCASE 열에서 대소문자만 바꾼 수정이 기록되지 않는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/collation.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '정렬 규칙이 같다고 보는 값으로 바꾼 수정도 기록한다' |

## 지적

`TEXT COLLATE NOCASE` 열의 값을 `draft` 에서 `Draft` 로 고치는 쓰기는 성공한다. 그런데 `undo()` 뒤에도 값이 `Draft` 로 남는다.

## 원인

기록 트리거는 `old.열 IS NOT new.열` 로 바뀐 열을 가려냈다. 이 비교는 열의 정렬 규칙을 따른다. `NOCASE` 열에서는 `draft` 와 `Draft` 가 같은 값이어서 기록이 남지 않았다.

## 수정

비교를 `old.열 COLLATE BINARY IS NOT new.열 OR typeof(old.열) <> typeof(new.열)` 로 바꿨다(`src/schema.ts` 의 `differs`). `RTRIM` 열에서 끝의 공백만 바뀐 수정도 같은 테스트로 확인한다.
