# red-08: 압축한 뒤에는 등록한 수정 트리거가 실행되지 않는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/compressed-replay-trigger.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '합친 버전에서도 등록한 수정 트리거가 수정으로 실행된다', 'ON CONFLICT REPLACE 로 선언한 UNIQUE 열을 맞바꾼 버전을 합쳐도 행이 사라지지 않는다' |

## 지적

`replayTrigger` 로 등록한 `AFTER UPDATE` 트리거가 캐시 테이블을 맞춘다. 제목을 a, b, c 로 고친 뒤 `compress('strong')` 하고 처음으로 이동하면 문서는 a 인데 캐시는 c 다. 압축하지 않으면 둘 다 a 다.

## 원인

합친 버전은 수정을 삭제와 추가로 나눠서 적용했다. UNIQUE 값을 맞바꾼 경우에 중간 상태가 제약을 어기지 않게 하려는 것이었다. 그래서 `AFTER UPDATE` 트리거는 실행되지 않았다.

## 수정

수정을 먼저 `UPDATE OR ABORT` 로 제자리에서 시도한다. 기록 순서로 한 번, 거꾸로 한 번 시도하고, 그래도 제약에 걸리는 행만 임시 테이블로 빼내서 삭제와 추가로 적용한다(`src/move.ts` 의 `applyMerged`). `OR ABORT` 가 없으면 `UNIQUE ON CONFLICT REPLACE` 열에서 겹친 행이 오류 없이 지워진다.

## 남은 것

다른 행과 UNIQUE 값이나 기본 키가 얽힌 수정은 여전히 삭제와 추가로 적용된다. 그래서 등록하는 트리거는 추가, 수정, 삭제를 모두 갖춰야 한다고 `replayTrigger` 의 계약에 적었다.
