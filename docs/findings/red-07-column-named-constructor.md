# red-07: 열 이름이 constructor 면 첫 쓰기가 실패한다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/column-name.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '열 이름이 객체의 기본 속성 이름과 같아도 된다' |

## 지적

`cars(id INTEGER PRIMARY KEY, constructor TEXT)` 를 등급 없이 `track` 하면 첫 INSERT 가 `no such column: NaN` 으로 실패한다.

## 원인

열의 등급을 `grades[열]` 로 읽었다. 등급을 주지 않은 열이 `constructor` 면 객체가 물려받은 속성(함수)이 읽혔고, 그것이 트리거 문장에 숫자로 들어갔다.

## 수정

`Object.hasOwn` 으로 직접 가진 속성만 읽는다. `track` 이 받은 등급 값을 검사하는 곳도 같은 방법으로 바꿨다(`src/schema.ts`).
