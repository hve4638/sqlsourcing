# adv-57: SQLite 판이 다른 두 연결이 UTF-16 파일을 함께 쓰면 U+FFFF 가 U+FFFD 가 된다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts 의 'node:sqlite restores a better-sqlite3 save point with U+FFFF in the %s' |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'SQLite 판이 다른 두 연결과 %s 파일' |

## 지적

두 연결이 같은 UTF-16le 파일을 지금 판의 라이브러리로 연다. `better-sqlite3`(SQLite 3.54.1)가 문서를 고치고 `node:sqlite`(3.50.4)가 저장점으로 이동하면, 본문의 U+FFFF 가 U+FFFD 로 바뀐다. U+FFFF 가 기본 키에 있으면 이동이 `HistoryError`(0 행)로 실패한다. 반대 방향(`node:sqlite` 가 적고 `better-sqlite3` 가 이동)은 바이트가 그대로다.

## 원인

adv-56 의 수정은 JSON 을 거친 바이트가 원래와 같은지를 실행 중인 SQLite 로 확인했다. SQLite 3.54 는 U+FFFE 와 U+FFFF 를 바꾸지 않으므로 비교를 통과하고, 값을 JSON 에 그대로 적었다. 같은 파일을 연 3.50 이나 3.51 이 그 JSON 을 읽으면 그 문자가 U+FFFD 로 바뀐다. 기본 키의 표현도 판에 따라 달라졌다. 3.54 는 보통 글로, 3.50 은 `$t` 로 적어서 한 행의 키가 기록에 두 가지 글로 남았다.

## 수정

U+FFFE 와 U+FFFF 는 비교에 맡기지 않고 바이트로 직접 찾는다(`src/schema.ts` 의 `lossy`). `instr(CAST(x AS BLOB), ...)` 로 FFFF 와, DB 의 바이트 순서에 맞춘 FFFE 를 찾는다. 바이트만 보므로 어느 판이 실행하든 결과가 같다. 두 글자의 경계에 걸친 바이트도 걸리는데, 그때는 따로 두는 값이 하나 늘 뿐이다. 짝이 없는 대리 문자는 3.50.4, 3.51.2, 3.54.1 이 똑같이 바꾸는 것을 17 가지 글로 확인했고, 예전처럼 비교로 가려낸다.

## 남은 것

이 세 판 밖의 SQLite 가 짝이 없는 대리 문자를 다르게 바꾸면 같은 문제가 그 문자에서 다시 생긴다. 판에 기대지 않고 짝이 없는 대리 문자를 SQL 로 찾는 방법은 찾지 못했다. UTF-16 DB 의 쓰기는 메모리 DB 에서 45~48 µs 다.
