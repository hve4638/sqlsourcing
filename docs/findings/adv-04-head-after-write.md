# adv-04: transaction 안에서 쓴 뒤에 읽은 head 가 쓰기 전의 값이다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '두 연결: 오래된 내용으로 저장하는 쓰기를 앱이 막을 수 있고, 현재 위치는 파일에 하나다' |

## 지적

`transaction` 안에서 본문을 고친 뒤에 `head` 와 본문을 읽는다. 본문은 새 값인데 `head` 는 `transaction` 을 시작하기 전의 값이다. 커밋한 뒤에 다른 연결이 그 쓰기를 되돌리면 `head` 비교가 통과해서 철회된 내용이 다시 저장된다.

## 원인

`head` 는 `transaction` 이 끝날 때 옮겼다. 그 전까지는 이전 버전을 돌려줬다.

## 수정

`transaction` 이 기록하는 테이블을 이미 바꿨으면 `head` 가 그 `transaction` 이 만드는 버전을 돌려준다. 아직 바꾸지 않았으면 시작하기 직전의 값이다(`src/history.ts`).

## 남은 것

오래된 쓰기를 막는 `head` 비교는 함수에서 쓰기보다 먼저 해야 한다. 계약에 적었다.
