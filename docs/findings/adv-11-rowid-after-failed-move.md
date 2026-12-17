# adv-11: 실패한 이동이 last_insert_rowid() 를 바꾼다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '라이브러리의 내부 작업은 last_insert_rowid() 를 바꾸지 않는다', _moved-tests/risks.test.ts 의 '기록하지 않는 테이블과의 외래 키를 어기는 이동은 거부한다' |

## 지적

A 가 문서 42 를 INSERT 한다. 그 뒤의 `undo()` 가 외래 키 오류로 거부되거나 `goto(999)` 가 없는 버전이라서 실패한다. A 의 `last_insert_rowid()` 가 42 에서 1 로 바뀐다. 이어서 `INSERT INTO comments VALUES (last_insert_rowid())` 를 실행하면 오류 없이 다른 문서 1 에 댓글이 붙는다.

## 원인

red-21 에서 넣은 `keepRowid` 는 값을 임시 테이블의 rowid 1 인 행에 적어 두었다. 그 INSERT 가 `last_insert_rowid()` 를 1 로 바꾼다. 내부 작업이 던지면 되돌리는 문장을 건너뛰었다. `ROLLBACK` 은 `last_insert_rowid()` 를 되돌리지 않는다.

## 수정

값을 `CAST(last_insert_rowid() AS TEXT)` 로 읽어서 JS 에 둔다. 글이어서 2^53 보다 큰 값도 그대로다. 내부 작업이 던져도 그 값으로 임시 테이블에 한 행을 넣어서 되돌린다(`src/sql.ts` 의 `keepRowid`). 이동, 압축, `savePoint` 는 `keepRowid` 를 트랜잭션 밖에서 불러서, SQLite 가 트랜잭션을 스스로 끝낸 경우에도 되돌린다(`src/move.ts`, `src/compress.ts`, `src/history.ts`). 쓰기 속도는 측정에서 차이가 없었다.

## 남은 것

`transaction` 의 준비 단계(버전 행을 넣는 곳)는 트랜잭션 안에서 되돌린다. 그 단계에서 디스크 가득 참 같은 오류로 SQLite 가 트랜잭션을 끝내면 값을 되돌리지 못한다.
