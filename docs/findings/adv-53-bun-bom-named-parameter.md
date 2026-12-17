# adv-53: bun 에서 이름 매개변수로 넘긴 U+FEFF 로 시작하는 값은 첫 문자가 빠진다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts 의 'a named parameter finds the document created with a positional key (%j)' |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '이름 매개변수로 넘긴 U+FEFF 로 시작하는 값도 그대로 묶는다' |

## 지적

`bun:sqlite` 에서 연결 A 가 U+FEFF 로 시작하는 문서 키를 `?` 로 저장한다. 연결 B 가 같은 키를 `?` 로 조회하면 찾는다. 이름 매개변수 객체 `[{ $slug: slug }]` 로 `UPDATE ... WHERE slug = $slug` 를 실행하면 바뀐 행이 0 이다. `SELECT hex($slug)` 로 보면 EFBBBF 가 빠져 있다. `node:sqlite` 와 `better-sqlite3` 는 두 방식 모두 1 행을 고친다.

## 원인

adv-51 의 보정은 `params` 배열의 원소가 문자열일 때만 U+FEFF 를 하나 더 붙였다. 이름 매개변수는 배열 안의 객체로 넘어가므로, 그 안의 문자열은 그대로 bun 에 전달되어 첫 문자가 떨어졌다.

## 수정

`bunSqlite` 어댑터의 보정이 이름 매개변수 객체의 값도 보게 했다(`src/drivers.ts`). 프로토타입이 `Object.prototype` 이거나 없는 객체만 이름 매개변수로 본다. `Uint8Array` 같은 BLOB 값은 건드리지 않는다. 고칠 값이 없으면 넘겨받은 배열과 객체를 그대로 전달한다.
