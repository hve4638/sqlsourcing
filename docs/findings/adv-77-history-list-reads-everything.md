# adv-77: 버전이 3만 개인 파일에서 최근 50건을 보여 주는 데 90 ms 가 걸린다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 기능을 추가함(versions 의 범위) |
| 보고자의 재현 테스트 | proto/history-list-contention.mjs |
| 회귀 테스트 | _moved-tests/features.test.ts 의 'versions 의 범위' 묶음 |

## 지적

한 문서에 짧은 한글 `label` 을 붙여서 3만 번 저장한다(node:sqlite, WAL 파일). `versions().slice(-50)` 으로 최근 50건을 꺼내는 시간이 버전 10,001개에서 24~26 ms, 30,001개에서 87~94 ms 다. 화면을 그리는 시간은 빼고 잰 값이다. 다시 실행해서 28 ms, 92 ms 를 얻었다.

## 원인

`versions()` 는 모든 버전을 읽어서 배열로 돌려준다. 범위를 정하는 인자가 없다. 버전 수에 비례해서 느려지고, 버전마다 `label` 을 hex 에서 푸는 일도 한다(adv-58). 과거 기록을 자주 확인하는 도구는 이 목록을 자주 그린다.

## 수정

`versions({ last, before, pathTo })` 를 넣었다(`src/history.ts`). `last` 는 id 가 큰 것부터 그 수만큼만 읽고, `before` 는 그 id 보다 앞의 것만 읽는다. `pathTo` 는 처음 상태에서 그 버전까지 부모를 따라 이어진 버전만 돌려준다. 버전 3만 개에서 `versions({ last: 50 })` 은 0.1 ms 다(메모리 DB). 인자가 없으면 전과 같게 모두 읽는다.
