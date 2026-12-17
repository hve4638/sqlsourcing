# adv-90: 오래 걸린 transaction 의 버전이 커밋되자마자 olderThan 보다 오래된 것이 된다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'the undo window starts when a sheet import becomes visible (import duration ...)' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 '오래 걸린 transaction 의 버전도 커밋한 때부터 olderThan 으로 지켜진다' |

## 지적

앨리스가 `transaction` 을 열고 10분 10초 뒤에 마지막 셀을 쓰고 커밋한다. 밥이 1 ms 뒤에 `compress('strong', { olderThan: 600000 })` 을 부르면 새 버전이 앞의 편집을 흡수해서, `alice.revert(alice.lastWrite)` 가 `HistoryError` 다. 걸린 시간이 1초면 지켜진다. `Date.now` 만 늘려서 세 드라이버에서 확인했다.

## 원인

버전의 시각(`Version.at`)을 `transaction` 이 시작할 때 찍었다. 압축은 이 시각으로 나이를 잰다. 앱이 그 편집을 보거나 취소할 수 있게 되는 때는 커밋한 때인데, 보존 시간은 그 전부터 흘렀다.

## 수정

시각을 버전의 행을 만드는 곳 한 군데에서만 정한다(`src/versions.ts` 의 `newVersion`). 시각을 받는 인자를 없앴다. 쓰기, 취소, 밖의 쓰기 묶기, 마이그레이션이 모두 이 함수를 지나간다. 처음에는 `transaction` 만 고쳐서 `revert` 가 시작할 때의 시각을 그대로 넘겼고, 보고자가 61초 걸린 취소로 다시 재현했다(src/shared-history-review.test.ts 의 211행). `transaction` 안에서 `versions` 로 읽는 만들고 있는 버전의 시각은 읽은 때의 시각이다. `Version.at` 의 주석에 적었다.

## 남은 것

API 가 동기 방식이어서 `transaction` 하나가 몇 분씩 걸리는 일은 드물다. 큰 가져오기와 짧은 보존 시간이 만나는 경우에 해당한다.
