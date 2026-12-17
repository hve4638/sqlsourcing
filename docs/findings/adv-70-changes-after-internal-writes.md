# adv-70: FTS5 테이블을 만드는 문장의 run 이 changes 1 을 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/changes.test.ts 의 FTS5 테스트(5행) |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '행을 바꾸지 않는 문장의 run 은 changes 가 0 이다' |

## 지적

마이그레이션에서 `CREATE VIRTUAL TABLE IF NOT EXISTS docs_search USING fts5(title)` 를 두 번 실행한다. 문서는 한 건도 넣지 않았다. 돌려준 `changes` 가 세 드라이버 모두 1, 0 이다. 계약 주석에는 행을 바꾸지 않은 DDL 은 0 이라고 적혀 있다. 데이터와 버전은 정상이다.

## 원인

FTS5 는 테이블을 만들 때 자기 저장 테이블에 행을 쓴다. 그 쓰기가 연결의 `changes()` 를 1 로 만들고 `total_changes()` 를 3 늘린다. adv-69 의 수정은 `total_changes()` 가 달라졌으면 값을 읽었으므로 이 1 을 그대로 돌려줬다. `better-sqlite3` 도 같은 방법이어서 1 을 준다. 드라이버 셋이 모두 같은 값을 주는 SQLite 의 동작이다.

## 수정

규칙을 줄였다(`src/drivers.ts` 의 `preparing`). 첫 낱말이 INSERT, UPDATE, DELETE, REPLACE 인 문장만 값을 읽고, 그 밖의 문장은 0 을 준다. `WITH` 로 시작하는 문장만 `total_changes()` 를 비교한다. DDL 과 PRAGMA 를 실행할 때 하던 조회 둘이 없어졌다. `better-sqlite3` 어댑터도 같은 길을 지나므로 세 드라이버가 0 을 준다.

## 남은 것

실용성이 낮은 지적이다. DDL 의 `changes` 를 읽는 앱은 드물고, 세 드라이버가 원래 같은 값을 줬다. 이 수정은 첫 낱말이 쓰기가 아닌 문장을 모두 0 으로 처리해서, 앞에 세미콜론이 있는 UPDATE 까지 0 이 되는 결함을 만들었다. adv-71 에서 고쳤다.
