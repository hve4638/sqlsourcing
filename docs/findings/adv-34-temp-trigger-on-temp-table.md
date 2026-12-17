# adv-34: 같은 이름의 TEMP 테이블에 건 TEMP 트리거를 이동 중에 뗀다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/temporary-trigger.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '같은 이름의 TEMP 테이블에 건 TEMP 트리거는 이동 중에도 떼지 않는다' |

## 지적

등록한 트리거가 `main.search` 를 고친다. TEMP 트리거가 그 변경을 `temp.docs` 에 반영하고, `temp.docs` 에 건 TEMP 트리거 `render` 가 `temp.preview` 를 고친다. `temp.docs` 는 기록하는 `main.docs` 와 이름만 같다. 쓰기에서는 끝까지 반영된다. `undo()` 뒤에는 `main.docs` 와 `temp.docs` 는 돌아오는데 `temp.preview` 만 그대로다. 중간 테이블의 이름을 바꾸면 모두 돌아온다.

## 원인

이동할 때 기록하는 테이블에 건 TEMP 트리거를 뗀다(red-20). `temp.sqlite_master` 의 `tbl_name` 에는 스키마가 없어서, `temp.docs` 에 건 `render` 도 `main.docs` 에 건 것으로 보고 뗐다. 떼어 놓은 동안 `temp.docs` 가 바뀌어도 `render` 가 실행되지 않았다.

## 수정

기록하는 테이블과 이름이 같은 TEMP 테이블이나 뷰가 있으면, 그 이름의 TEMP 트리거는 정의에 `ON main.` 이라고 적은 것만 뗀다(`src/move.ts`). 스키마를 적지 않은 이름은 SQLite 가 TEMP 테이블을 먼저 가리키기 때문이다.

## 남은 것

트리거를 만든 뒤에 같은 이름의 TEMP 테이블을 만든 경우는 가려내지 못한다. 그 트리거는 파일의 테이블에 걸려 있지만 정의에는 스키마가 없어서 떼지 않는다. 이동 중에 실행되어 효과가 겹칠 수 있다. 기록하는 테이블에 TEMP 트리거를 걸 때는 `ON main.테이블` 로 적는 것이 안전하다.
