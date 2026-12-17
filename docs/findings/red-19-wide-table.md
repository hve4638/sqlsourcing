# red-19: 열이 251개 이상인 테이블은 track 할 수 없다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/wide-table.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '열이 수백 개인 테이블도 기록한다' |

## 지적

열이 251개인 테이블을 `track` 하면 기록 트리거를 만들 때 `too many terms in compound SELECT` 로 실패한다. 250개면 된다.

## 원인

기록 트리거는 열마다 식을 하나 이상 만든다. 열이 많으면 문장 하나가 SQLite 의 한도(UNION ALL 500항, 함수 인자 수, 식의 깊이)를 넘는다.

## 수정

열을 묶음으로 나눠서 문장을 만든다. UNION ALL 은 200항씩, `json_object` 는 50쌍씩 만들어 `json_patch` 로 합치고, OR 조건과 `max` 도 묶음으로 나눈다(`src/schema.ts`). SQLite 의 기본 열 한도인 2000열까지 세 드라이버에서 쓰기, 이동, 압축을 확인했다.
