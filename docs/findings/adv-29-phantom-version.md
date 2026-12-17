# adv-29: 읽기만 하는 transaction 안에서 versions() 가 곧 사라질 버전을 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'transaction 안에서 읽은 versions 에는 아직 기록이 없는 버전이 없다' |

## 지적

마이그레이션 버전 1 만 있는 파일에서 `alice.transaction(() => alice.versions())` 가 버전 1 과 2 를 돌려준다. 쓰기도 이동도 없었다. 바로 뒤에 다른 연결에서 읽으면 버전 1 뿐이다. 이 목록을 화면에 보여 주면 이동할 수 없는 버전이 보인다.

## 원인

`transaction` 은 시작할 때 버전 행을 미리 만들고, 기록이 하나도 생기지 않으면 끝날 때 지운다. 그 안에서 부른 `versions()` 는 그 행을 그대로 돌려줬다. adv-02 에서 읽기 전용 `transaction` 으로 `head` 와 내용을 함께 읽으라고 안내한 뒤로 이 경로가 흔해졌다.

## 수정

`versions()` 가 지금 열린 `transaction` 의 버전은 기록이 있을 때만 돌려준다(`src/history.ts`). `head` 가 쓴 뒤에만 그 버전을 가리키는 것(adv-04)과 같은 기준이다. `versions` 의 계약에 적었다.
