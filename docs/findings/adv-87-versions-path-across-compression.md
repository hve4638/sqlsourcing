# adv-87: versions 의 pathTo 가 읽는 도중에 압축이 끼면 빈 목록을 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'a path to a real version is either populated or reported missing during compression' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 'versions 의 범위' 묶음에 있는 '읽는 도중에 다른 연결이 압축해도 한 시점의 목록을 돌려준다' |

## 지적

`versions({ pathTo: 2 })` 가 버전 2 가 있는지 읽은 직후에 다른 연결이 버전 2 를 3 으로 합치면, 뒤의 조회가 빈 목록을 돌려준다. 압축 전이면 `[1, 2]` 이고 압축 뒤면 `HistoryError` 여야 한다. 빈 목록은 어느 시점의 결과도 아니다.

## 원인

adv-83 과 같은 원인이다. 버전이 있는지 보는 문장과 목록을 읽는 문장이 트랜잭션 없이 따로 실행됐다.

## 수정

`versions` 의 조회들을 읽기 트랜잭션 하나로 묶었다(`src/history.ts` 의 `versions`, `src/sql.ts` 의 `snapshot`). 이미 `transaction` 이나 `view` 안이면 그대로 실행한다. 조회 문장을 둘 이상 실행하는 읽기는 `changes` 와 `versions` 둘이고, 둘 다 묶었다.
