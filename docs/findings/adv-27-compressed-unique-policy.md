# adv-27: UNIQUE 제약의 충돌 처리가 IGNORE 나 ROLLBACK 이면 합친 버전으로 이동하지 못한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/compressed-unique-policy.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 'UNIQUE 제약의 충돌 처리가 %s 여도 맞바꾼 버전을 합친 뒤에 이동한다' (ABORT, FAIL, IGNORE, ROLLBACK, REPLACE) |

## 지적

문서 두 개의 UNIQUE 이름을 임시 이름을 거쳐서 맞바꾼다(커밋 세 번). 사용자 트리거는 없다. 압축하지 않으면 제약의 충돌 처리가 ABORT, FAIL, IGNORE, ROLLBACK, REPLACE 가운데 무엇이든 왕복한다. `compress('strong')` 뒤에는 IGNORE 와 ROLLBACK 에서 `goto` 가 실패한다. 실패한 뒤에 `head` 와 문서는 그대로다.

## 원인

adv-26 에서 이동의 문장에 붙였던 `OR ABORT` 를 뺐다. 그 뒤로 제약에 정한 충돌 처리가 그대로 적용된다. 합친 버전의 수정을 제자리에서 시도할 때 중간 상태가 겹치면, IGNORE 는 그 수정을 오류 없이 건너뛰어서 0행 오류가 나고, ROLLBACK 은 이동의 트랜잭션을 끝낸다. adv-26 에서는 REPLACE 만 따로 다뤘다.

## 수정

충돌 처리를 따로 정한 제약이 있을 수 있는 테이블의 수정은 모두 제자리에서 시도하지 않고 처음부터 임시 테이블 경로로 보낸다(`src/move.ts`). 그런 제약은 테이블의 정의에 CONFLICT 라는 낱말이 있어야만 선언할 수 있으므로, 그 낱말로 가려낸다.

## 남은 것

그런 테이블에서는 합친 버전의 수정이 항상 삭제와 추가로 적용된다. 등록한 수정 트리거는 실행되지 않고 삭제와 추가 트리거가 실행된다.
