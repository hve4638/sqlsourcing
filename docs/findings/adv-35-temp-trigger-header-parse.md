# adv-35: 열 이름이 begin 이면 main 에 건 TEMP 트리거를 떼지 못한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/temporary-table-replay.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'TEMP 트리거의 정의가 복잡해도 main 에 건 것을 가려낸다' |

## 지적

연결에 `temp.events` 가 있다. 그 뒤에 `CREATE TEMP TRIGGER notify_start AFTER UPDATE OF "begin" ON main.events ...` 로 파일의 테이블에 트리거를 건다. 다른 연결이 시각을 바꾼 것을 이 연결에서 `undo()` 하면 시각은 돌아오지만 알림 테이블에 행이 하나 더 생긴다. 트리거가 이동 중에 실행된 것이다.

## 원인

adv-34 의 수정은 트리거의 정의에서 `ON main.` 을 정규식으로 찾았고, 찾는 범위를 첫 `BEGIN` 앞으로 잘랐다. 따옴표 안의 열 이름 `"begin"` 을 본문의 시작으로 잘못 보고 그 앞에서 잘라서, 뒤에 있는 `ON main.events` 를 보지 못했다.

## 수정

정의를 낱말로 나눠서 읽는다(`src/move.ts` 의 `words`, `onMain`). 따옴표로 감싼 이름과 글, 대괄호와 백틱으로 감싼 이름, 주석을 가려낸다. ON 은 예약어여서 따옴표 없이 처음 나오는 ON 이 대상 테이블 앞의 ON 이다. 그 뒤에 스키마 이름과 점이 오고 스키마가 `main` 이면 파일의 테이블에 건 것으로 본다.
