# adv-17: ASCII 가 아닌 글자의 대소문자만 다른 테이블을 같은 테이블로 본다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'ASCII 가 아닌 글자의 대소문자만 다른 테이블은 다른 테이블로 본다' |

## 지적

SQLite 는 `Éditions` 와 `éditions` 를 서로 다른 테이블로 만든다. 앞의 것만 기록하고, 뒤의 것이 앞의 것을 `ON DELETE RESTRICT` 로 가리킨다. 두 연결 모두 외래 키를 켰고 과거의 위반도 없다. A 가 42 를 만들고 B 가 42 를 가리키는 행을 저장한 뒤에 A 의 `undo()` 가 성공해서 `foreign_key_check` 위반이 생긴다.

## 원인

adv-09 에서 넣은 검사가 테이블 이름을 `toLowerCase()` 로 맞춰서 비교했다. SQLite 는 이름의 대소문자를 ASCII 글자에서만 가리지 않는데, `toLowerCase()` 는 `É` 도 `é` 로 바꾼다. 그래서 기록하지 않는 자식 테이블을 기록하는 테이블로 보고 검사를 건너뛰었다.

## 수정

ASCII 글자만 소문자로 바꾸는 `fold` 를 쓴다(`src/sql.ts`, `src/move.ts`). 소스에 남은 `toLowerCase()` 는 없다.
