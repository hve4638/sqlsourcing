# adv-91: 잘못된 옵션으로 거부된 쓰기 뒤에 lastWrite 가 앞의 값으로 남는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'a failed outer save with an invalid base clears lastWrite just like a SQL error' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 'lastWrite 는 이 연결의 마지막 쓰기가 만든 버전이고, 다른 연결의 쓰기와 상관없다' |

## 지적

성공한 쓰기 뒤에 가장 바깥의 `run` 이 잘못된 `base`(-1)로 거부되면 `lastWrite` 가 null 이 아니고 앞의 버전 번호다. 던진 쓰기는 null 이라는 규칙과 다르다.

## 원인

옵션을 검사하는 코드가 `lastWrite` 를 정하는 try 의 앞에 있었다.

## 수정

가장 바깥의 쓰기 전체를 한 함수(`write`)로 옮기고, 그 함수가 던지면 어디서 던졌든 null 로 정한다(`src/history.ts` 의 `transaction`). 옵션마다 따로 처리하지 않는다. `view` 안에서 거부된 쓰기도 같은 경로다.
