# adv-81: UNIQUE ON CONFLICT REPLACE 테이블에서 revert 가 다른 사용자의 행을 지운다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'reverting a rename preserves a page another author created at the old slug' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 '제약이 겹친 행을 지우게 되어 있는 테이블에서 다른 행을 지우는 취소는 거부한다' |

## 지적

`slug TEXT UNIQUE ON CONFLICT REPLACE` 인 테이블에서 앨리스가 1번 문서의 slug 를 intro 에서 overview 로 바꾸고, 밥이 새 2번 문서를 intro 로 저장한다. `revert(앨리스의 버전)` 이 성공하고 밥의 문서가 지워진다. 세 드라이버에서 같다.

## 원인

취소는 그 버전의 기록을 거꾸로 적용한다. slug 를 intro 로 되돌리는 UPDATE 가 밥의 행과 겹치는데, 제약이 겹친 행을 지우게 되어 있어서 오류 없이 밥의 행을 지운다. 두 행은 기본 키가 달라서 같은 곳을 바꿨는지 보는 검사(`clash`)에는 걸리지 않는다. 이동에서는 테이블이 그 버전의 내용과 같아서 이런 겹침이 생기지 않는다.

## 수정

거꾸로 적용한 뒤에, 새 기록의 추가와 삭제가 그 버전의 삭제와 추가를 정확히 상쇄하는지 테이블마다 센다(`src/move.ts` 의 `revert`). REPLACE 가 지운 행도 기록 트리거가 삭제로 기록하므로 수가 맞지 않는다. 맞지 않으면 `ConflictError` 를 던지고 모두 되돌린다. 지운 행을 되살리는 추가가 다른 행을 지우는 경우도 같은 검사에 걸린다.

## 남은 것

제약이 `ON CONFLICT IGNORE` 면 거꾸로 적용한 문장이 아무 행도 바꾸지 않아서 `HistoryError`(기록과 테이블이 어긋났다)로 실패한다. 데이터는 바뀌지 않는다.
