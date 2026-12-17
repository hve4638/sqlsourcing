# adv-86: 값이 그대로인 저장 뒤에 transaction 안에서 읽은 head 는 앞의 버전이다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 기능을 추가함(lastWrite) |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'an unchanged autosave using the documented personal undo pattern preserves the previous author’s edit'. 대조는 'comparing heads inside the transaction only queues undo for an actual edit' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 'lastWrite 는 이 연결의 마지막 쓰기가 만든 버전이고, 다른 연결의 쓰기와 상관없다' |

## 지적

밥이 제목을 고친 뒤에 앨리스가 본문을 이미 저장된 값으로 다시 저장한다. adv-84 에서 고친 안내대로 `transaction` 안에서 `run` 뒤에 `head` 를 돌려주면, 이 UPDATE 는 `changes` 가 1 인데 기록이 없어서 돌려준 번호가 밥의 버전이다. 그 번호로 `revert` 하면 밥의 제목이 되돌아간다. 다른 연결이 끼어드는 순서가 없어도 일어난다.

## 원인

adv-84 에서 고친 안내가 모자랐다. 라이브러리는 값이 바뀐 열만 기록하고, 기록이 없으면 버전을 만들지 않는다. 그때 `transaction` 안의 `head` 는 시작할 때의 현재 위치 그대로다.

## 수정

`History.lastWrite` 를 넣었다(`src/history.ts`). 그 `History` 의 마지막 `run` 이나 가장 바깥 `transaction` 이 만든 버전이고, 버전을 만들지 않았으면 null 이다. 다른 연결의 쓰기는 이 값을 바꾸지 않는다. 처음에는 `transaction` 안에서 쓰기 전후의 `head` 를 비교하라고 문서만 고쳤다. 안내가 두 번 틀렸고 앱이 지킬 주의 사항만 늘어서, 사용자의 지침(진입장벽을 높이지 않는다)에 따라 값을 돌려주는 쪽으로 바꿨다. `revert` 의 계약 주석, README, DESIGN.md 는 `lastWrite` 를 쓰도록 고쳤다.

## 남은 것

보고자의 대조 테스트(쓰기 전후의 `head` 비교)도 여전히 맞는 방법이다.
