# adv-59: 다른 연결이 쓰는 중이면 최신인 파일도 열리지 않는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts 의 'a new WAL reader can open a migrated document (writer active=%s)' |
| 회귀 테스트 | _moved-tests/migrate.test.ts 의 '다른 연결이 쓰는 중에도 최신인 파일은 쓰기 잠금 없이 연다 (journal_mode=%s)' |

## 지적

스키마와 트리거가 최신인 WAL 파일이다. 연결 A 가 문서를 고치고 아직 커밋하지 않았다. 연결 B 의 SELECT 는 직전 커밋의 내용을 읽는다. 이어서 B 가 같은 마이그레이션 목록으로 `openHistory` 를 부르면 SQLITE_BUSY 로 실패한다. A 가 커밋한 뒤에 다시 부르면 성공한다. `busy_timeout` 은 0 이고 세 드라이버가 같다. 데이터가 사라지는 것은 아니고, 읽으려는 새 연결이 열리지 않는다.

## 원인

`openHistory` 는 설치와 트리거 갱신을 항상 `BEGIN IMMEDIATE` 안에서 했다. 할 일이 있는지는 그 안에서 확인했다. 그래서 할 일이 없는 파일을 열 때도 쓰기 잠금을 두 번 잡았고, 다른 연결이 쓰기 잠금을 잡고 있으면 첫 `BEGIN IMMEDIATE` 에서 실패했다. 마이그레이션은 이미 잠금 없이 먼저 확인하고 있었다.

## 수정

설치와 트리거 갱신도 먼저 읽기만으로 확인한다(`src/schema.ts` 의 `install`, `refreshTriggers`). 형식 번호가 이 판과 같고 트리거 정의가 같으면 쓰기 트랜잭션을 열지 않는다. 다르면 잠금을 잡고, 잡은 뒤에 다시 확인한다. 그 사이에 다른 연결이 먼저 했을 수 있기 때문이다. `openHistory` 의 계약 주석과 `DESIGN.md` 의 '여러 연결' 에 이 동작을 적었다. 최신인 파일을 여는 동안 `BEGIN` 이 한 번도 실행되지 않는 것을 테스트로 확인한다.

## 남은 것

할 일이 있는 열기(처음 설치, 새 마이그레이션, 예전 판의 트리거)는 쓰기 잠금이 필요하다. 다른 연결이 쓰는 중이면 SQLITE_BUSY 가 그대로 나오고, 기다리는 시간은 앱이 `PRAGMA busy_timeout` 으로 정한다. 저널 모드가 WAL 이 아니면 다른 연결이 커밋하는 짧은 순간에는 읽기도 SQLITE_BUSY 가 된다. 이것은 SQLite 의 잠금 방식이다.
