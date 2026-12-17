# adv-32: openHistory 가 last_insert_rowid() 를 바꾼다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/last-insert-id.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'openHistory 는 연결의 last_insert_rowid() 를 바꾸지 않는다' |

## 지적

기록이 없는 DB 의 연결에서 문서 1 과 42 를 넣은 뒤에 `openHistory(driver)` 를 처음 부른다. 마이그레이션이 없어도 `last_insert_rowid()` 가 42 에서 1 로 바뀐다. 이어서 `INSERT INTO comments VALUES (last_insert_rowid())` 를 실행하면 오류 없이 문서 1 에 댓글이 붙는다.

## 원인

red-21 과 adv-11 에서 `last_insert_rowid()` 를 보존하게 한 곳은 쓰기, 이동, 압축, `savePoint` 다. `openHistory` 는 빠져 있었다. 처음 열 때 `_h_` 테이블에 넣는 행, 마이그레이션의 버전 행이 이 값을 바꿨다.

## 수정

`openHistory` 가 하는 일 전체를 `keepRowid` 로 감쌌다(`src/index.ts`). 설치, 마이그레이션, 트리거 다시 만들기가 모두 들어간다. 마이그레이션이 실패해도 값을 되돌린다. `openHistory` 의 계약에 적었다.

## 남은 것

마이그레이션 함수가 한 INSERT 도 `openHistory` 가 끝난 뒤의 `last_insert_rowid()` 에 남지 않는다.
