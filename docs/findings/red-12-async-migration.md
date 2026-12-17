# red-12: 비동기 마이그레이션이 끝나기 전에 커밋된다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/async-migration.test.ts |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '비동기 마이그레이션은 거부하고 되돌린다' |

## 지적

`async` 마이그레이션 함수를 넘겨도 `openHistory` 가 오류 없이 열린다. 함수가 끝나기 전에 DDL 과 마이그레이션 버전이 커밋된다. 타입 검사도 통과한다.

## 원인

`openHistory` 는 동기 함수여서 돌려받은 Promise 를 기다리지 않았고, 검사도 하지 않았다.

## 수정

마이그레이션의 결과가 Promise 면 `HistoryError` 를 던지고 그 단계를 되돌린다(`sync`). 비동기 함수는 그 뒤에도 `await` 다음 줄을 실행하므로, 함수가 돌아온 뒤에는 마이그레이션 도구(`m`)의 모든 호출을 거부한다(`src/migrate.ts`).
