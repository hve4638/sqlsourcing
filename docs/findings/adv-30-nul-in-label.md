# adv-30: U+0000 이 든 label 과 저장점 이름이 node:sqlite 에서 잘려서 돌아온다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'label 과 저장점 이름은 U+0000 이 들어 있어도 그대로 돌아온다' |

## 지적

`draft\0review` 를 버전의 `label` 과 저장점 이름으로 넘긴다. `node:sqlite` 에서 `savePoint()` 는 원래 이름을 돌려주지만 `savePoints()` 와 `versions()` 는 `draft` 만 돌려준다. 저장된 바이트는 온전하다. `bun:sqlite` 와 `better-sqlite3` 는 그대로 돌려준다.

## 원인

adv-05 와 같은 `node:sqlite` 의 읽기 동작이다. 글을 U+0000 앞까지만 돌려준다. adv-05 에서는 앱이 직접 조회하므로 `CAST` 를 쓰라고 안내했다. 이번에는 라이브러리의 목록 함수가 조회하므로 앱이 바꿀 수 없다.

## 수정

`versions()` 와 `savePoints()` 가 `label` 과 `name` 을 `CAST(... AS BLOB)` 으로 읽어서 JS 에서 UTF-8 로 푼다(`src/history.ts`). BLOB 은 세 드라이버 모두 끝까지 돌려준다.
