# adv-88: 취소할 변경이 없는 revert 가 다른 사용자의 버전 번호를 돌려준다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 고침. 그 경우가 없어짐 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'redoing a revert with no remaining changes preserves a later title edit' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 '압축이 합친 버전은 취소하지 않고, olderThan 보다 최근인 버전은 그대로 취소한다' |

## 지적

본문이 draft 에서 temporary 로 갔다가 draft 로 돌아왔고, 압축 뒤에 그 버전의 `changes` 가 빈 목록이다. 그 뒤에 밥이 제목을 저장한다. 앨리스가 `revert(그 버전, { merged: true })` 를 부르면 변경이 없어서 현재 위치, 곧 밥의 버전 번호를 돌려준다. 문서의 안내대로 '돌려받은 버전을 다시 취소' 하면 밥의 제목이 되돌아간다.

## 원인

`revert` 의 계약이 그랬다. 버전을 만들지 않았을 때 현재 위치를 돌려줬다. 그 번호는 호출한 쪽이 만든 버전이 아니다.

## 수정

취소할 변경이 없는 버전은 변경이 서로 지워진 합친 버전뿐이다. `revert` 가 합친 버전을 거부하게 되면서(adv-82) 이 경우가 없어졌다. 합치지 않은 버전에는 기록이 있고, 겹침 검사를 지났으면 거꾸로 적용한 문장이 모두 값을 바꾼다. 그래서 `revert` 는 항상 새 버전을 만들고 그 번호를 돌려준다.

## 남은 것

처음에는 버전을 만들지 않았을 때 null 을 돌려주게 고쳤다. `merged` 옵션을 빼면서 돌려주는 타입을 `number` 로 되돌렸다.
