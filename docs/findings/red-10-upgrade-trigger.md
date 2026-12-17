# red-10: 라이브러리를 올려도 예전 기록 트리거가 그대로 남는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/upgrade-trigger.test.ts, src/fixtures/v1-nocase.sql |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '예전 판이 만든 기록 트리거는 열 때 다시 만들고, 같으면 건드리지 않는다' |

## 지적

0.1.0 으로 만든 DB 를 지금 코드로 열고 UPDATE 하면 red-01 의 문제가 그대로 나온다. 새로 만든 DB 에서는 나오지 않는다.

## 원인

기록 트리거는 DB 파일에 있다. 트리거 정의를 고친 판으로 올려도 다음 마이그레이션 전까지는 예전 트리거가 기록했다.

## 수정

`openHistory` 가 열 때마다 이 판이 만드는 트리거 문장과 `sqlite_master` 의 문장을 비교한다. 다르면 다시 만들고, 같으면 아무것도 쓰지 않는다(`src/schema.ts` 의 `refreshTriggers`).
