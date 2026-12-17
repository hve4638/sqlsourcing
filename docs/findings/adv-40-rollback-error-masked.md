# adv-40: 등록한 트리거의 RAISE(ROLLBACK) 오류가 합친 버전에서는 다른 오류로 바뀐다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/replay-trigger-fail.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '등록한 트리거가 거부하면 이동이 실패하고 아무것도 바뀌지 않는다 (압축=%s, %s)' |

## 지적

등록한 트리거가 `RAISE(ROLLBACK, 'index paused')` 로 이동을 거부한다. 압축하지 않았으면 그 오류가 그대로 전달된다. 압축했으면 "SQLite 가 이 트랜잭션을 이미 되돌렸다"는 `HistoryError` 가 대신 나온다. `head` 와 데이터는 두 경우 모두 그대로다.

## 원인

adv-25 에서 합친 버전의 제자리 시도에 저장점을 넣었다. 시도가 실패하면 저장점으로 되돌리는 문장을 실행한다. `RAISE(ROLLBACK)` 은 트랜잭션 전체를 끝내므로 저장점도 없어지고, 그 문장이 던진 오류가 원래 오류를 가렸다.

## 수정

저장점으로 되돌리는 문장이 실패하면 원래 오류를 던진다(`src/move.ts` 의 `applyMerged`).
