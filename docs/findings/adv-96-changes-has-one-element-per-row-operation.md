# adv-96: changes 는 행마다가 아니고 행을 바꾼 연산마다 원소 하나를 준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 계약의 문구를 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'the change list counts individual row operations before compression' |
| 회귀 테스트 | 없음 |

## 지적

한 `transaction` 에서 같은 행의 제목과 본문을 `UPDATE` 둘로 고치면 `changes` 가 같은 `key` 의 원소 둘을 준다. 압축이 합친 뒤에는 원소 하나다. `src/types.ts` 는 "행마다 원소 하나" 라고 적고 있었다.

## 원인

구현은 기록된 줄을 그대로 풀어서 주고, 순서와 내용이 맞다. 계약의 문구가 틀렸다.

## 수정

코드는 고치지 않았다. `History.changes` 의 주석과 DESIGN.md 를 "행을 바꾼 연산마다 원소 하나, 한 버전에서 같은 행을 여러 번 바꿨으면 같은 `key` 가 여러 번 나온다, 합친 버전은 행마다 하나" 로 고쳤다.
