# adv-42: 읽기만 하는 transaction 이 파일을 바꾼다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '읽기만 하는 transaction 은 파일을 바꾸지 않는다' |

## 지적

연결 A 가 `transaction` 안에서 `head` 와 본문만 읽는다. `head`, 본문, 버전 목록은 그대로인데, 다른 연결 B 의 `PRAGMA data_version` 이 바뀐다. 이 값을 새 편집의 신호로 쓰는 화면은 다른 편집자가 읽기만 해도 다시 읽게 된다. 보고자는 데이터 손실이 아니고 제약으로 정할 수도 있다고 적었다.

## 원인

`transaction` 은 시작할 때 버전 행을 넣고 `_h_state` 에 그 번호를 적었다. 기록이 생기지 않으면 끝에 지웠다. 넣었다가 지운 변경도 커밋되므로 파일이 바뀌었다. adv-02 에서 `head` 와 내용을 `transaction` 하나에서 함께 읽으라고 안내했기 때문에, 읽기만 하는 `transaction` 은 흔한 경로다.

## 수정

버전 행을 시작할 때 만들지 않고, 그 `transaction` 의 첫 `run` 때 만든다. 이 방법은 adv-43 에서 다시 바꿨다. `run` 을 거치지 않은 쓰기(`get` 으로 실행한 `INSERT ... RETURNING`)는 버전 번호 없이 기록되는데, `transaction` 이 끝날 때와 `head` 나 `versions()` 를 읽을 때 그 기록을 이 `transaction` 의 버전에 넣는다(`settle`). 읽기만 하는 `transaction` 은 이제 아무것도 쓰지 않는다. 버전 번호도 건너뛰지 않는다.

## 남은 것

제약으로 정하지 않고 고친 이유는 속도다. 파일 DB(저널 방식, 기본 동기화)에서 쓰기 한 번은 디스크 동기화 때문에 19ms 쯤 걸린다. 읽기만 하는 `transaction` 도 커밋을 했으므로 같은 시간이 들었을 것이다. 지금은 20µs 쯤이다. 문장마다 버전을 만드는 쓰기는 조회가 하나 늘어서 메모리 DB 기준 30µs 에서 31 ~ 34µs 가 되었다. 그동안의 쓰기 속도 측정은 메모리 DB 로 한 것이다. 파일 DB 에서는 디스크 동기화가 시간의 대부분이다.
