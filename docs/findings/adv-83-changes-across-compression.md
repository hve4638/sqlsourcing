# adv-83: changes 가 읽는 도중에 다른 연결이 압축하면 기본 키가 빠진 결과를 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'the change inspector returns a complete row key across a concurrent compression' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 '읽는 도중에 다른 연결이 압축해도 한 시점의 내용을 돌려준다' |

## 지적

`changes(tip)` 이 셀을 읽는 문장과 기본 키를 읽는 문장 사이에 다른 연결이 압축을 커밋하면, tip 이 남아 있어도 `key` 가 `{ id: undefined }` 로 온다. WAL 파일과 두 연결로 그 순서를 고정해서 확인했다.

## 원인

`changes` 는 조회 문장 둘을 트랜잭션 없이 실행했다. 압축은 기록을 지우고 새 id 로 다시 넣으므로, 첫 문장이 읽은 기록의 id 를 둘째 문장이 찾지 못한다.

## 수정

조회들을 읽기 트랜잭션 하나로 묶었다(`src/sql.ts` 의 `snapshot`, `src/history.ts` 의 `changes`). 처음 읽은 시점이 끝까지 유지된다. 버전이 있는지와 바닥을 읽는 문장도 같은 시점을 읽는다. 이미 `transaction` 이나 `view` 안이면 그대로 실행한다.

## 남은 것

WAL 이 아닌 파일에서는 읽기 트랜잭션이 열려 있는 동안 다른 연결의 커밋이 기다린다. `changes` 한 번은 변경 하나에 0.03 ms 다.
