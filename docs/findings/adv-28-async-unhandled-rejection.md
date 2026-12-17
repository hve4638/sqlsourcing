# adv-28: 거부한 비동기 함수의 Promise 가 처리되지 않은 거부로 남는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/async-migration-rejection.test.ts |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '거부한 비동기 함수가 나중에 실패해도 처리되지 않은 거부로 남지 않는다' |

## 지적

`async` 마이그레이션이 `await` 뒤에 `m.exec` 를 부른다. `openHistory` 가 던진 `HistoryError` 를 호출한 쪽이 잡아도, 조금 뒤에 `unhandledRejection` 이 발생한다. Node 와 Bun 에서 같다. 테이블은 만들어지지 않는다.

## 원인

red-12 의 수정은 함수가 Promise 를 돌려주면 `HistoryError` 를 던지고, 그 뒤로 마이그레이션 도구의 호출을 막는다. `await` 뒤의 `m.exec` 는 막힌 도구가 던진 오류로 실패하고, 그 오류는 함수의 Promise 에 담긴다. 이 Promise 는 라이브러리만 받았고 아무 처리도 하지 않았다. Node 는 처리되지 않은 거부가 있으면 기본 설정에서 프로세스를 끝낸다.

## 수정

Promise 를 거부하기 전에 그 Promise 에 빈 처리기를 붙인다(`src/sql.ts` 의 `sync`). 잘못 쓴 것은 동기 오류로 이미 알렸으므로 나중의 거부는 받아서 버린다. `transaction` 에 넘긴 비동기 함수도 같은 `sync` 를 지나가서 함께 고쳐졌다.
