# adv-72: 매개변수의 getter 가 실행한 INSERT 가 WITH SELECT 의 changes 에 섞인다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고치지 않고 계약으로 정함 |
| 보고자의 재현 테스트 | src/changes.test.ts 의 이름 매개변수 getter 테스트(5행) |
| 회귀 테스트 | 없음 |

## 지적

`transaction` 안에서 이름 매개변수 객체의 getter 가 문서 한 행을 INSERT 하고 그 ID 를 돌려준다. 이 객체로 `SELECT ...` 와 `WITH doc AS (...) SELECT ...` 를 `run` 한다. 두 문장이 직접 바꾼 행은 0 인데, `node:sqlite` 와 `bun:sqlite` 에서 `changes` 가 0, 1 이다. `better-sqlite3` 는 0, 0 이다.

## 원인

`WITH` 로 시작하는 문장은 조회인지 쓰기인지 첫 낱말로 알 수 없어서, 실행 앞뒤의 `total_changes()` 를 비교한다(adv-69, adv-71). 드라이버는 문장을 실행하는 도중에 매개변수 객체의 값을 읽는다. 그때 getter 가 INSERT 를 실행하면 `total_changes()` 가 늘고 `changes()` 가 1 이 되어서, 조회 문장이 한 행을 바꾼 것처럼 보인다.

## 수정

코드는 고치지 않았다. 가려내려면 문장이 읽기 전용인지 알아야 하는데, `node:sqlite` 와 `bun:sqlite` 는 그것을 알려 주지 않는다. 값을 미리 읽어 두는 방법은 드라이버가 읽는 속성과 달라져서 adv-55 의 결함이 다시 생긴다. SQL 글에서 쓰기 낱말을 찾는 방법은 `replace()` 함수 같은 것에 걸려서 경우를 줄일 뿐이다. 대신 `History.run` 의 계약 주석에 적었다. `params` 의 값을 읽을 때 실행되는 코드가 같은 연결에 쓰면 안 되고, 값은 먼저 구해서 넘긴다.

## 남은 것

값을 읽는 도중에 같은 연결에 쓰는 매개변수는 실제 앱에서 쓸 이유가 없다고 봤다. ID 를 먼저 INSERT 로 얻고, 그 값을 다음 문장에 넘기면 된다. 사용자가 고치기를 원하면 SQL 글에서 쓰기 낱말이 없는 `WITH` 문장을 조회로 가르는 방법으로 대부분의 경우를 막을 수 있다.
