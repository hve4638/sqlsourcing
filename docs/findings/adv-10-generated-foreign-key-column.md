# adv-10: 외래 키가 가리키는 생성 열이 바뀌는 이동은 검사하지 않는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '외래 키가 가리키는 %s 생성 열이 바뀌는 이동도 검사한다' (STORED, VIRTUAL) |

## 지적

기록하는 `docs` 에 생성 열 `slug AS (lower(title)) UNIQUE` 가 있고, 기록하지 않는 `comments.slug` 가 `docs(slug)` 를 가리킨다. A 가 제목을 `Old` 에서 `New` 로 바꾸고 B 가 `slug = 'new'` 인 댓글을 단다. A 의 `undo()` 는 성공하고 `docs.slug` 가 `old` 로 돌아간다. 댓글은 없는 `new` 를 가리킨다. STORED 와 VIRTUAL 모두 같다.

## 원인

adv-09 의 수정은 가리켜지는 열을 고친 이동에서만 검사했다. 고친 열은 기록에서 읽는데, 생성 열은 기록에 없다. 기록에는 `title` 만 있어서 `slug` 가 바뀐 것을 알지 못했다.

## 수정

외래 키에 든 열이 기록하는 열이 아니면(생성 열이면), 그 테이블의 어떤 수정으로도 바뀐 것으로 보고 검사한다(`src/move.ts` 의 `checkForeignKeys`). 기록하는 자식의 생성 열이 기록하지 않는 부모를 가리키는 경우에도 같은 규칙을 쓴다.

## 남은 것

생성 열이 외래 키에 든 테이블은 본문만 고친 버전을 되돌릴 때도 자식 테이블을 모두 읽는다.
