# adv-26: 등록한 트리거가 고치는 테이블의 충돌을 합친 버전이 삭제와 추가로 덮는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '등록한 트리거가 고치는 테이블에서 난 충돌은 이동을 실패시킨다 (압축=%s)', '식으로 만든 UNIQUE 색인의 값을 맞바꾼 버전을 합친 뒤에도 이동한다' |

## 지적

문서 1 의 이름을 `original`, `draft`, `published` 로 바꾼다. 다른 연결이 비어 있는 이름 `original` 을 검색 행 2 로 저장한다. `search.slug` 는 UNIQUE 이고 `docs.slug` 는 아니다. 등록한 수정 트리거는 `UPDATE` 를, 추가 트리거는 `INSERT OR REPLACE` 를 쓴다. 압축하지 않고 처음으로 가면 `UNIQUE constraint failed: search.slug` 로 거부되고 아무것도 바뀌지 않는다. 압축하면 성공하고 검색 행 2 가 사라진다.

## 원인

adv-25 의 수정은 `UNIQUE constraint failed` 로 시작하는 오류를 모두 다른 행과 겹친 것으로 보고 미뤘다. 이 오류는 문서 테이블이 아닌 검색 테이블에서 난 것이다. 미룬 수정은 삭제와 추가로 다시 적용되었고, 추가 트리거의 `INSERT OR REPLACE` 가 검색 행 2 를 덮었다.

## 수정

같은 테이블 안에서 겹친 오류만 미룬다(`src/move.ts` 의 `overlaps`). SQLite 의 오류 글은 `UNIQUE constraint failed: 테이블.열` 이고, 식으로 만든 색인이면 `index '색인'` 이다. 글에 나온 테이블이 이동하는 테이블이 아니면 오류를 그대로 던진다. 이렇게 바꾸면서 이동의 문장에서 `OR ABORT` 를 모두 뺐다. `OR ABORT` 는 트리거 안의 `INSERT OR REPLACE` 를 ABORT 로 바꿔서 다른 테이블의 가짜 충돌을 만들기 때문이다. `OR ABORT` 가 막던 문제(`UNIQUE ON CONFLICT REPLACE` 열에서 겹친 행이 오류 없이 지워짐)는 다른 방법으로 막는다. 정의에 REPLACE 라는 낱말이 있는 테이블의 수정은 제자리에서 시도하지 않고 처음부터 임시 테이블 경로로 보낸다.

## 남은 것

삭제와 추가로 적용되는 수정에서는 추가 트리거가 실행된다. 추가 트리거가 `INSERT OR REPLACE` 를 쓰면 다른 행을 덮을 수 있다는 점은 그대로다. 수정 트리거와 추가 트리거의 충돌 처리가 다르면 합친 버전과 합치지 않은 버전의 결과가 다를 수 있다. 등록하는 세 트리거는 같은 결과를 내도록 만들어야 한다.
