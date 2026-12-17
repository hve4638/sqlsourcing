# adv-58: UTF-16 DB 에서 label 과 저장점 이름의 U+FFFE, U+FFFF 가 U+FFFD 가 된다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/history-text-encoding.test.ts 의 'history names round-trip in a %s database (%j)' |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'label 과 저장점 이름은 넘긴 글 그대로 돌아온다 (%s)', _moved-tests/risks.test.ts 의 'SQLite 판이 다른 두 연결과 %s 파일' |

## 지적

UTF-16le 나 UTF-16be DB 에서 `savePoint` 와 `label` 에 v, U+FFFE, U+FFFF 로 된 글을 준다. `node:sqlite`(SQLite 3.50.4)와 `bun:sqlite`(3.51.2)에서 `savePoint()` 가 돌려준 이름은 그대로인데 `savePoints()` 와 `versions()` 에는 v 와 U+FFFD 두 개가 나온다. UTF-8 DB 와 `better-sqlite3`(3.54.1)는 통과한다. 한 파일을 두 드라이버로 열면, Node 가 쓴 이름은 저장된 바이트부터 U+FFFD 다. `better-sqlite3` 가 쓴 이름은 저장된 바이트가 U+FFFF 인데 Node 의 목록에서만 U+FFFD 로 보인다.

## 원인

이름은 `json_extract(?, '$')` 로 쓰고 `json_quote(열)` 로 읽었다(adv-31). SQLite 는 함수가 돌려준 UTF-8 글을 바로 DB 의 인코딩으로 바꾼다. UTF-16 DB 에서 SQLite 3.50, 3.51 은 그 변환에서 U+FFFE 와 U+FFFF 를 U+FFFD 로 바꾼다. 그래서 쓸 때 한 번, 읽을 때 한 번 바뀌었다. adv-56 과 adv-57 의 수정은 기록 트리거가 적는 값만 다뤘다.

## 수정

이름을 SQLite 의 변환에 맡기지 않는다(`src/sql.ts` 의 `appText`, `appRead`, `readText`). 쓸 때는 JS 에서 글을 DB 인코딩의 바이트로 바꿔서 hex 로 넘기고 `CAST(unhex(?) AS TEXT)` 로 저장한다. BLOB 을 `CAST` 하면 바이트가 그대로 글이 된다. 읽을 때는 `hex(열)` 로 받아서 JS 에서 푼다. hex 는 ASCII 여서 드라이버가 바꾸는 것(U+0000 에서 자르기, 첫 U+FEFF 떼기)도 함께 피한다. 저장되는 값은 예전과 같은 TEXT 이므로 이미 있는 이름도 그대로 읽힌다. `Uint8Array` 를 바로 묶는 방법도 시험했는데, `node:sqlite`(3.50.4)는 UTF-16 DB 에서 그 바이트를 UTF-8 로 읽어서 변환했다. 그래서 `unhex` 를 거친다.

## 남은 것

label 이 있는 쓰기는 메모리 DB 에서 3~6 µs 늘었다(`PRAGMA encoding` 을 한 번 읽고 hex 를 만든다). label 이 없는 쓰기는 그대로다. 앱이 자기 테이블에 묶어 넣는 글은 라이브러리를 거치지 않으므로, UTF-16 DB 와 SQLite 3.50, 3.51 에서는 SQLite 가 U+FFFE 와 U+FFFF 를 U+FFFD 로 바꿔서 저장한다. 이것은 라이브러리 없이도 같다.
