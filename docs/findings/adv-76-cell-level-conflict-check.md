# adv-76: 같은 행의 다른 셀을 고친 두 편집은 셀별 조건으로 둘 다 남는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 기능을 추가함(base) |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts 의 'a cell predicate accepts independent cell edits and rejects a stale edit to the same cell' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 'base' 묶음 |

## 지적

밥이 한 행의 title 과 status 를 읽는다. 앨리스가 title 을 고친다. 밥이 읽었던 값을 조건에 넣어서 title 과 status 를 따로 저장하면, 낡은 title 저장은 0 행이고 그대로인 status 저장은 1 행이다. 두 사람의 편집이 모두 남는다. 이때 파일의 `head` 는 이미 달라져 있어서, `head` 로 막는 방법이었다면 밥의 status 저장도 거부됐다.

## 원인

결함이 아니고, 문서에 적은 두 방법의 차이를 보여 주는 사례다. `head` 비교는 파일 전체가 단위여서 서로 상관없는 편집도 충돌로 본다. 값 비교는 셀이 단위여서 정확하지만, 앱이 열마다 조건을 써야 하고 틀리기 쉽다(adv-02, 03, 48, 49).

## 수정

쓰기 옵션 `base` 를 넣었다(`src/types.ts` 의 `WriteOptions.base`, `src/changes.ts` 의 `checkBase`). 앱은 읽을 때의 `head` 를 넘긴다. 쓰기가 끝나면 그 쓰기가 남긴 기록을 `base` 와 현재 위치 사이의 버전들이 남긴 기록과 비교해서, 같은 곳을 바꿨으면 `ConflictError` 를 던지고 쓰기를 되돌린다. 사이의 버전에는 다른 연결이 되돌린 버전도 들어간다. `base` 가 압축으로 사라졌거나 마이그레이션보다 앞이면 거부한다. 안쪽 `transaction` 에는 줄 수 없다.

## 남은 것

기본 키 값을 바꾼 수정이 끼면 그 테이블 전체를 겹친 것으로 본다. 쓰기가 읽기만 한 행은 검사하지 않는다. 검사 시간은 `base` 와 현재 위치 사이의 변경 수에 비례한다(100개 앞이면 0.5 ms, 3만 개 앞이면 0.1초). `base` 를 주지 않은 쓰기는 전과 같다. 측정(`proto/shared-sheet.mjs`, node:sqlite, WAL 파일, 1000행에 정수 256열, 버전 64개): 저장 한 번 0.24 ms, 64개 버전을 건너가는 이동 12~17 ms, 압축 3~9 ms, 압축한 뒤의 이동 10~14 ms.
