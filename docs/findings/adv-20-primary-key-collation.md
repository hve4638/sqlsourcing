# adv-20: 기본 키의 정렬 규칙이 열과 다르면 이동이 두 행을 고른다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/primary-key-collation.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '기본 키 색인의 정렬 규칙이 열의 정렬 규칙과 달라도 행을 정확히 찾는다' |

## 지적

`docs(space INTEGER, slug TEXT COLLATE NOCASE, PRIMARY KEY (space, slug COLLATE BINARY))` 에 `(1, 'Report')` 가 있다. `(1, 'report')` 를 넣는 것은 정상이다. 그 INSERT 를 `undo()` 하면 `HistoryError`(2행)로 실패한다. 이동은 되돌아가서 행과 `head` 는 그대로지만, 그 앞의 버전으로 갈 수 없다. 수정을 되돌릴 때도 같다.

## 원인

이동은 `열 = 기록의 키` 로 행을 찾는다. 이 비교는 열의 정렬 규칙(NOCASE)을 따른다. 기본 키 색인은 BINARY 여서 `Report` 와 `report` 가 서로 다른 행인데, 비교는 둘을 같다고 본다.

## 수정

행을 찾는 조건에 `열 COLLATE BINARY = 기록의 키` 를 더했다(`src/move.ts` 의 `where`, `remove`). 기록의 키는 저장된 값 그대로이므로 BINARY 비교는 한 행만 고른다. 열의 규칙으로 하는 비교도 남겼다. 기본 키 색인이 열의 규칙을 따르는 보통의 경우에는 그쪽이 색인을 쓰고, 이번 경우에는 BINARY 쪽이 색인을 쓴다. 30만 행 테이블에서 정수 키, NOCASE 글 키, 열은 NOCASE 이고 키는 BINARY 인 경우, 두 열 키(WITHOUT ROWID)를 재서 모두 0.3 ~ 0.7ms 였다.
