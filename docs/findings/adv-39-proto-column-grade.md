# adv-39: 이름이 __proto__ 인 열에 준 등급이 저장되지 않는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/compression-keep-boundary.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '이름이 __proto__ 인 열에도 등급을 줄 수 있다' |

## 지적

스키마에 `__proto__ TEXT` 열이 있다. `m.track('docs', { __PROTO__: 'keep' })` 는 성공하지만 `_h_tables.grades` 에 `{}` 가 저장된다. 그 열을 두 번 바꾼 뒤에 `compress('strong')` 하면 남아야 할 버전이 사라진다.

## 원인

adv-38 에서 넣은 `spelled` 가 등급의 열 이름을 스키마의 표기로 바꾸면서 `out[이름] = 등급` 으로 객체를 만들었다. 이름이 `__proto__` 면 이 대입은 속성을 만들지 않는다. 객체의 원형을 바꾸려는 대입으로 처리되고, 값이 글이어서 아무 일도 일어나지 않는다. red-07 과 같은 종류의 문제다.

## 수정

객체를 `Object.fromEntries` 로 만든다(`src/schema.ts` 의 `spelled`). 이 방법은 이름이 `__proto__` 여도 속성을 만든다. 소스에서 열 이름을 키로 객체에 대입하는 곳이 더 있는지 찾았고, 다른 곳은 없었다.
