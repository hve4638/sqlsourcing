# red-18: JSON 함수가 만든 글이 되돌리기와 다시 실행 뒤에 NULL 이 된다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/json-text.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'JSON 함수가 만든 글도 글로 기록한다' |

## 지적

`json_object('x', 1)` 의 결과를 TEXT 열에 넣는다. `undo()` 와 `redo()` 뒤에 그 열이 NULL 이다. `json_quote` 로 만든 글은 따옴표가 사라진다.

## 원인

SQLite 의 JSON 함수가 만든 글에는 JSON 표시(subtype)가 붙는다. 이 표시는 트리거 안의 `new.열` 에도 남아 있다. 기록을 만드는 `json_object` 가 그 값을 글이 아닌 JSON 값으로 넣었다.

## 수정

글 값에 빈 글을 이어 붙여서(`값 || ''`) 표시를 지운 뒤에 기록한다(`src/schema.ts` 의 `plain`). `CAST(값 AS TEXT)` 로는 표시가 지워지지 않았고, `substr` 은 U+0000 에서 글을 자른다.
