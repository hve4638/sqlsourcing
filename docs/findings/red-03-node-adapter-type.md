# red-03: README 의 node:sqlite 예제가 타입 검사를 통과하지 못한다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/node-adapter.test.ts |
| 회귀 테스트 | `pnpm typecheck`. `_moved-tests/test-helpers.ts` 가 `nodeSqlite(new DatabaseSync(path))` 를 그대로 쓴다. |

## 지적

`nodeSqlite(new DatabaseSync(':memory:'))` 한 줄이 TS2345 로 실패한다. 실행은 된다.

## 원인

`DatabaseSync` 의 `changes` 와 `lastInsertRowid` 는 `number | bigint` 인데, 어댑터가 받는 타입은 `number` 만 허용했다.

## 수정

어댑터가 받는 문장의 `run` 결과 타입을 `number | bigint` 로 넓혔다(`src/drivers.ts`).
