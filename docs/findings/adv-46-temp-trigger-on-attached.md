# adv-46: 붙인 DB 의 같은 이름 테이블에 건 TEMP 트리거를 이동 중에 뗀다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/temporary-trigger.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '붙인 DB 의 같은 이름 테이블에 건 TEMP 트리거는 이동 중에도 떼지 않는다' |

## 지적

`ATTACH` 로 붙인 `aux` 에 `main.docs` 와 이름이 같은 `aux.docs` 가 있다. TEMP 트리거를 `ON aux.docs` 로 건다. `undo()` 는 성공하고 `main.docs` 와 `aux.docs` 는 돌아오는데, 그 트리거가 갱신하는 `temp.preview` 만 그대로다. `aux` 의 테이블 이름을 바꾸면 모두 돌아온다.

## 원인

adv-34 와 adv-35 의 수정은 같은 이름의 TEMP 테이블이 있을 때만 트리거의 정의에서 스키마를 읽었다. TEMP 테이블이 없으면 그 이름의 TEMP 트리거를 모두 파일의 테이블에 건 것으로 보고 뗐다. `ON aux.docs` 로 건 트리거도 그렇게 뗐다.

## 수정

정의에 스키마를 적었으면 TEMP 테이블이 있든 없든 그것을 본다. `main` 일 때만 뗀다. 스키마를 적지 않았으면 전과 같다. 같은 이름의 TEMP 테이블이나 뷰가 없을 때만 뗀다(`src/move.ts` 의 `targetSchema`).
