# adv-78: 버전 3만 개를 압축하는 0.7초 동안 다른 사용자의 저장이 기다리거나 실패한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 기능을 추가함(maxChanges). 번호는 문서에 적음 |
| 보고자의 재현 테스트 | proto/history-list-contention.mjs, src/concurrent-document-edit.test.ts 의 'a WAL editor sees the previous history until compression commits, then can retry its save' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 'compress 의 maxChanges' 묶음 |

## 지적

별도 워커가 `compress('strong')` 로 버전 29,999개를 없애는 데 673~680 ms 가 걸린다. 그동안 다른 연결의 조회는 압축 전의 본문과 `head` 를 읽는다. `busy_timeout` 이 40 ms 인 저장은 41 ms 뒤에 잠금 오류로 실패하고, 한도를 60초로 두고 다시 시도하면 629 ms 뒤에 성공한다. 압축이 커밋된 뒤에는 `head` 는 같은데, 앱이 기억해 둔 버전 번호로 `goto` 하면 `HistoryError` 다.

## 원인

설계대로다. 압축은 쓰기 트랜잭션 하나로 실행하고, 합쳐진 버전의 번호는 없어진다. 혼자 쓰는 도구에서는 문제가 아닌데, 여러 사용자가 쓰는 중에는 압축 시간만큼 모든 저장이 멈춘다. 앱이 '과거 보기' 나 '내 편집' 용으로 기억해 둔 번호도 압축 뒤에는 쓸 수 없다.

## 수정

압축 옵션 `maxChanges` 를 넣었다(`src/compress.ts` 의 `scan`). 한 번의 호출에서 읽을 기록 줄 수의 한도다. 앱은 0 을 돌려줄 때까지 여러 번 부르고, 호출 사이에 다른 연결이 쓴다. 한도를 버전 수로 세지 않은 이유는, 이미 합친 버전에 이어 붙이면 그 버전의 기록을 전부 다시 읽어서 한 번의 시간이 줄지 않기 때문이다. 버전 3만 개(1000행을 돌아가며 수정)를 `maxChanges: 2000` 으로 합치면 31번에 나뉘고 한 번이 최대 60 ms 다. 번호에 대해서는 `compress` 의 계약 주석에 적었다. 사라진 번호는 `goto`, `view`, `revert`, `base` 에 쓸 수 없고, 지켜야 하는 버전은 저장점으로 지킨다.

## 남은 것

기록이 한도보다 많은 버전은 한도를 주는 동안에는 더 합쳐지지 않는다. 새 행을 넣기만 한 버전들은 한도 크기의 덩어리로 남고, 한도 없이 부르면 하나로 합쳐진다. 나눠서 한 압축의 전체 시간은 한 번에 한 것보다 길다(위의 경우 1.1초와 0.7초).
