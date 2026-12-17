# red-15: 드라이버가 정수를 bigint 로 주면 되돌리기가 실패한다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/safe-integers.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '드라이버가 정수를 bigint 로 줘도 동작한다' |

## 지적

`better-sqlite3` 의 `defaultSafeIntegers(true)` 나 `bun:sqlite` 의 `safeIntegers: true` 로 연 연결에서는 INSERT 직후의 `undo()` 가 실패한다. `versions()` 의 `id`, `parent`, `at` 도 bigint 로 온다.

## 원인

라이브러리가 내부에서 읽은 정수를 `=== 1` 처럼 number 와 비교했다. `1n === 1` 은 거짓이다.

## 수정

내부에서 읽는 정수를 모두 `Number()` 로 바꾼다. `versions()` 와 `savePoints()` 도 number 를 돌려준다. 앱이 읽는 값은 건드리지 않아서 `9007199254740993n` 같은 값은 그대로 나온다. `Driver` 의 계약에 정수는 number 나 bigint 로 올 수 있다고 적었다.
