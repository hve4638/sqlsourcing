# adv-43: transaction 안의 첫 run 에서 changes() 가 라이브러리의 문장을 가리킨다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'transaction 안에서 앱의 SQL 이 읽는 changes() 는 직전의 앱 문장을 가리킨다' |

## 지적

`transaction` 안에서 `all('UPDATE ... RETURNING id')` 가 아무 행도 바꾸지 못한다. 바로 뒤의 `SELECT changes()` 는 0 이다. 그런데 그다음의 `run('INSERT INTO saved_edits SELECT 1 WHERE changes() = 1')` 이 한 줄을 넣는다. 문서는 그대로인데 성공 이력이 커밋된다.

## 원인

adv-42 에서 버전 행을 `transaction` 의 첫 `run` 때 만들게 했다. 그 `run` 의 앱 문장 바로 앞에서 라이브러리가 버전 행을 INSERT 해서 `changes()` 가 1 이 되었다. `transaction` 안에서 문장 사이에 읽는 `changes()` 는 정확하다는 계약(red-22)을 어겼다.

## 수정

함수를 실행하는 동안 라이브러리가 쓰는 문장을 하나도 실행하지 않게 했다(`src/history.ts` 의 `transaction`). 트리거는 버전 번호 없이 기록하고, 함수가 끝난 뒤에 버전 행을 만들어서 그 기록에 번호를 적는다. `run` 한 번도 같은 경로를 지난다. 함수 안에서 `head` 와 `versions()` 를 읽으면 끝날 때 만들 버전이 보이는데, 번호는 `sqlite_sequence` 에서 읽기만 한다(`src/versions.ts` 의 `nextVersion`). adv-42 의 결과(읽기만 하는 `transaction` 은 아무것도 쓰지 않음)는 그대로다.

## 남은 것

기록마다 번호를 한 번 더 적어야 해서 쓰기가 조금 느려졌다. 메모리 DB 기준으로 `transaction` 안의 쓰기가 한 줄에 8µs 에서 9µs 로, 문장마다 버전을 만드는 쓰기가 31 ~ 34µs 에서 35 ~ 36µs 가 되었다. `_h_state.version` 은 이제 쓰지 않고 항상 NULL 이다. 트리거의 정의는 바꾸지 않았다.
