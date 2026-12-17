# adv-37: savePoint 가 돌려준 이름과 저장된 이름이 다르다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'label 과 저장점 이름은 넘긴 글 그대로 돌아온다 (%s)' |

## 지적

제목 `v1📌` 을 `slice(0, 3)` 으로 잘라서 저장점 이름으로 쓴다. 자른 글은 짝이 없는 대리 문자(U+D83D)로 끝난다. `savePoint()` 가 돌려준 이름의 끝은 U+D83D 이고, `savePoints()` 로 읽은 같은 저장점의 이름 끝은 U+FFFD 다.

## 원인

adv-31 에서 이름을 JSON 으로 쓰게 하면서, 짝이 없는 대리 문자를 저장하기 전에 U+FFFD 로 바꾸게 했다. SQLite 의 글은 그런 문자를 담을 수 없어서 드라이버도 같은 일을 한다. `savePoint()` 가 돌려주는 객체에는 바꾸기 전의 이름을 넣었다.

## 수정

`savePoint()` 가 저장된 이름을 돌려준다(`src/history.ts`, `src/sql.ts` 의 `stored`). `savePoint` 의 계약에 이 바꿈을 적었다. `label` 도 같은 규칙으로 저장된다.
