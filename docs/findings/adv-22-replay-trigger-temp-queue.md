# adv-22: 등록한 트리거의 변경이 TEMP 테이블을 거치면 외래 키 검사에서 빠진다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '등록한 트리거의 변경이 TEMP 테이블을 거쳐 가도 외래 키를 검사한다' |

## 지적

등록한 트리거가 `search_rows` 를 고친다. 그 테이블의 TEMP 트리거가 TEMP 테이블 `rename_queue` 에 행을 넣고, 그 TEMP 테이블의 TEMP 트리거가 파일의 `card_index` 를 고친다. 다른 연결이 `card_index` 의 행에 북마크를 단 뒤에 `undo()` 하면 성공하고, 북마크가 없는 행을 가리킨다. 중간 테이블이 TEMP 가 아니면 거부된다.

## 원인

adv-21 의 수정은 트리거의 정의를 따라가면서 테이블 이름을 찾는데, 찾을 이름의 목록에 파일의 테이블과 뷰만 넣었다. TEMP 테이블은 목록에 없어서 거기서 따라가기가 끊겼다.

## 수정

TEMP 테이블과 TEMP 뷰도 목록에 넣는다(`src/move.ts` 의 `replayTargets`). TEMP 테이블은 기록하는 테이블과 이름이 같아도 다른 테이블이므로 목록에서 빼지 않는다.
