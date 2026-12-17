# adv-56: UTF-16 DB 에서 U+FFFF 가 든 글이 되돌린 뒤에 U+FFFD 가 된다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/imported-text-replay.test.ts 의 'a UTF-16 save point preserves U+FFFF in the document %s' |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '%s DB 에서 JSON 을 거치지 못하는 글도 그대로 되돌린다' |

## 지적

UTF-16le DB 의 본문에 A 와 U+FFFF(바이트 4100FFFF)가 있다. 저장점을 만들고 본문을 한 번 고친 뒤에 저장점으로 이동하면, 이동은 성공하는데 본문이 4100FDFF(A 와 U+FFFD)다. 같은 값이 TEXT 기본 키면 본문만 고쳤는데도 이동이 `HistoryError`(0 행)로 실패한다. 이 글은 올바른 UTF-16 이다. `node:sqlite`(SQLite 3.50.4)와 `bun:sqlite`(3.51.2)에서 실패하고 `better-sqlite3`(3.54.1)에서는 통과한다.

## 원인

기록 트리거는 값을 JSON 으로 적는다. JSON 함수는 UTF-8 로 일하므로, UTF-16 DB 에서는 값이 UTF-8 로 바뀌었다가 `_h_log` 에 UTF-16 으로 다시 저장된다. SQLite 3.50, 3.51 은 UTF-8 을 읽을 때 U+FFFE 와 U+FFFF 를 U+FFFD 로 바꾼다. 짝이 없는 대리 문자도 같은 자리에서 바뀐다(낮은 쪽 대리 문자 뒤에 글자가 있으면 U+FFFD 가 아닌 다른 글자가 된다). 기록에 적히는 순간에 값이 달라졌으므로 이동은 달라진 값을 되돌렸고, 키가 달라지면 행을 찾지 못했다. 이전까지는 짝이 없는 대리 문자만 알려진 제약으로 문서에 적어 두었다.

## 수정

UTF-16 DB 의 기록 트리거가 글마다 JSON 을 거친 바이트를 원래 바이트와 비교한다(`src/schema.ts` 의 `lossy`). 다르면 BLOB 이나 실수처럼 `changes` 에 표시만 남기고 원본을 `_h_blobs` 에 둔다. 기본 키의 그런 글은 `pk` 에 `{"$t": "hex"}` 로 적는다. hex 는 DB 인코딩 그대로의 바이트여서 변환을 거치지 않는다. 이동은 `$t` 를 `CAST(unhex(...) AS TEXT)` 로 되읽고(`src/move.ts` 의 `keys`), 압축은 키 열이 바뀐 기록에서 같은 표현을 만든다(`src/compress.ts` 의 `blobKey`). BLOB 키의 `$b` 와 표시가 달라서 바이트가 같은 BLOB 키와 섞이지 않는다. UTF-8 DB 의 트리거에는 이 비교를 넣지 않았다. 트리거는 열 때마다 정의를 비교해서 다시 만들므로, 이미 있는 UTF-16 파일도 다음에 열 때부터 새 트리거로 기록한다. 짝이 없는 대리 문자도 같은 방법으로 해결되어 문서의 제약을 지웠다.

## 남은 것

이 수정 전에 UTF-16 DB 에 적힌 기록은 이미 값이 달라져 있어서 고칠 수 없다. UTF-16 DB 의 쓰기는 글 값마다 비교가 하나 늘었다. 메모리 DB 에서 쓰기 한 번이 44 µs 다(UTF-8 DB 는 38 µs). `pk` 에 `$t` 표현이 새로 생겼지만 파일 형식 번호는 2 그대로 두었다. 형식 2 를 쓰는 판이 아직 배포되지 않았기 때문이다.
