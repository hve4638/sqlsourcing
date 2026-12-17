# adv-13: 등록한 수정 트리거가 안에서 REPLACE 를 쓰면 이동이 실패한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/replay-trigger-replace.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '등록한 수정 트리거가 안에서 REPLACE 를 써도 이동한다 (압축=%s)' |

## 지적

`replayTrigger` 로 등록한 `AFTER UPDATE` 트리거가 `INSERT OR REPLACE INTO search` 로 검색 행을 맞춘다. 추가와 삭제 트리거도 등록했다. 제목을 두 번 고친 뒤에 처음으로 `goto` 하면 `UNIQUE constraint failed: search.id` 로 실패한다. 같은 상태에서 `compress('strong')` 을 먼저 하면 성공한다.

## 원인

red-08 을 고치면서 이동의 수정 문장을 `UPDATE OR ABORT` 로 바꿨다. SQLite 에서 문장에 붙인 충돌 처리는 그 문장이 실행하는 트리거 안의 문장에도 적용된다. 그래서 트리거의 `INSERT OR REPLACE` 가 ABORT 로 실행되어 실패했다. 합친 버전은 실패한 수정을 삭제와 추가로 다시 적용해서 통과했다.

## 수정

합치지 않은 버전의 수정에서 `OR ABORT` 를 뺐다(`src/move.ts` 의 `apply`). 그런 버전은 기록을 쓴 순서 그대로 되짚으므로 다른 행과 겹치지 않는다. `UNIQUE ON CONFLICT REPLACE` 열 때문에 SQLite 가 지운 행도 기록에 있어서 순서대로 되살아난다. 합친 버전의 제자리 수정에는 `OR ABORT` 를 남겼다. 거기서는 중간 상태가 다른 행과 겹칠 수 있고, `OR ABORT` 가 없으면 `UNIQUE ON CONFLICT REPLACE` 열에서 겹친 행이 오류 없이 지워진다.

## 남은 것

합친 버전에서는 안에서 REPLACE 를 쓰는 수정 트리거가 걸린 수정이 삭제와 추가로 적용된다. 등록하는 트리거는 추가, 수정, 삭제를 모두 갖춰야 한다는 계약(red-08)이 이 경우를 포함한다.
