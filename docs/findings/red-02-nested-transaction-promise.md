# red-02: 안쪽 transaction 이 Promise 를 돌려줘도 거부하지 않는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/nested-transaction.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'transaction 은 여러 문장을 버전 하나로 묶고, 던지면 모두 되돌린다' |

## 지적

`transaction` 안에서 다시 부른 `transaction` 의 함수가 `Promise.resolve()` 를 돌려줘도 `HistoryError` 가 나지 않는다.

## 원인

Promise 검사가 바깥 `transaction` 의 경로에만 있었다. 안에서 다시 부른 경우에는 함수를 그대로 실행하고 결과를 돌려줬다.

## 수정

안쪽 경로도 같은 검사(`sync`)를 지나가게 했다(`src/history.ts`). 안쪽에서 던지면 바깥의 쓰기까지 되돌아간다.
