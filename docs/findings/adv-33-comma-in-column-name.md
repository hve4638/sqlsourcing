# adv-33: 열 이름에 쉼표가 있으면 맞바꾼 버전을 합친 뒤에 이동하지 못한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '열 이름에 쉼표가 있어도 UNIQUE 값을 맞바꾼 버전을 합친 뒤에 이동한다' |

## 지적

`"Family, given" TEXT UNIQUE` 열의 값을 두 편집자가 임시 값을 거쳐 맞바꾼다. 압축하지 않으면 이동이 정상이다. `compress('strong')` 뒤에는 `UNIQUE constraint failed: docs.Family, given` 으로 실패한다.

## 원인

adv-26 에서 넣은 `overlaps` 가 오류 글의 열 목록을 쉼표와 공백으로 나눴다. 열 이름에 쉼표와 공백이 있으면 열 하나가 두 조각이 되고, 둘째 조각이 `docs.` 로 시작하지 않아서 다른 테이블의 충돌로 보았다.

## 수정

글을 나누지 않고, 이 테이블의 열 이름으로 앞에서부터 맞춰 본다(`src/move.ts` 의 `overlaps`). 색인에는 생성 열도 들 수 있어서 숨은 열까지 읽는다.
