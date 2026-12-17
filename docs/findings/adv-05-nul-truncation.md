# adv-05: node:sqlite 가 U+0000 이 든 글을 잘라서 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고치지 않고 문서에 조건을 적음 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts (비교를 `CAST(body AS BLOB) IS ?` 로 바꿔서 통과한다) |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '두 연결: 오래된 내용으로 저장하는 쓰기를 앱이 막을 수 있고, 현재 위치는 파일에 하나다' |

## 지적

본문이 `middle\0end` 다. `node:sqlite`(Node 22.22)로 읽으면 `middle` 만 온다. 그 뒤에 다른 연결이 본문을 실제로 `middle` 로 줄이면, 읽었던 값과 비교하는 조건이 통과한다.

## 원인

`node:sqlite` 의 읽기 동작이다. `bun:sqlite` 와 `better-sqlite3` 는 그대로 돌려준다. 라이브러리의 기록과 이동은 SQL 안에서만 값을 다뤄서, 세 드라이버 모두에서 U+0000 뒤의 바이트를 되돌리기와 다시 실행 뒤에도 보존한다.

## 수정

라이브러리는 고치지 않았다. 값 비교는 드라이버가 저장된 값을 그대로 돌려줄 때만 맞다고 문서에 적었다. 그런 글이 있을 수 있으면 `CAST(body AS BLOB)` 으로 읽고 `CAST(body AS BLOB) IS ?` 로 비교한다.
