# adv-19: 기록이 십만 줄을 넘는 버전을 압축하면 실패한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침. 고치는 중에 이동의 속도 결함을 함께 찾아서 고침 |
| 보고자의 재현 테스트 | src/bulk-compression.test.ts |
| 회귀 테스트 | _moved-tests/compress.test.ts 의 '기록이 십만 줄이 넘는 버전도 합치고 이동한다' |

## 지적

빈 테이블에 문장 하나로 150000행을 넣고, 다음 버전에서 한 행을 더 넣는다. `compress('strong')` 이 Node 22.22 에서 `RangeError: Maximum call stack size exceeded` 로 실패한다. `node:sqlite` 와 `better-sqlite3` 에서 같고, Bun 1.3.10 은 통과한다. 실패한 뒤에 버전과 행은 그대로다.

## 원인

adv-15 에서 넣은 코드가 합친 기록의 등급을 `Math.max(0, ...배열)` 로 구했다. 이 호출은 배열의 원소를 함수 인자로 넘긴다. 기록이 십만 줄을 넘으면 Node 의 호출 스택 한도에 걸린다.

## 수정

배열을 펼치지 않고 `reduce` 로 구한다(`src/compress.ts`). 바로 윗줄의 같은 호출도 함께 바꿨다.

## 남은 것

회귀 테스트를 쓰다가 보고에 없던 결함을 하나 더 찾았다. 15만 줄짜리 버전을 지나는 `goto` 가 10분 안에 끝나지 않았다. 추가를 되돌리거나 삭제를 다시 실행하는 문장이 `DELETE FROM 테이블 WHERE EXISTS (SELECT 1 FROM _h_log WHERE 테이블.키 = ...)` 였고, SQLite 는 이 문장을 테이블의 행마다 하위 질의를 실행해서 처리한다. 100만 행 테이블에서 추가 한 번을 되돌리는 데 260ms 가 걸렸다. 키를 하위 질의에서 먼저 구하는 `(기본 키) IN (SELECT ... FROM _h_log WHERE id = ?)` 로 바꿨다(`src/move.ts` 의 `remove`). 지금은 100만 행 테이블에서도 0.4 ~ 0.6ms 다. 이 결함은 처음 구현부터 있었다. 그동안의 속도 측정을 100행 테이블로만 해서 드러나지 않았다.
