# adv-84: run 이 끝난 뒤에 읽은 head 는 다른 사용자의 버전일 수 있다

| | |
|---|---|
| 보고 | adversarial, 2026-12-03 |
| 결과 | 문서를 고침 |
| 보고자의 재현 테스트 | src/shared-history-review.test.ts 의 'personal undo using head after run identifies the author who just saved' |
| 회귀 테스트 | _moved-tests/features.test.ts 의 '이름이 없는 버전이 앞의 버전을 흡수했으면 편집 하나로 취소하지 않는다'(쓰는 transaction 안에서 번호를 읽는다) |

## 지적

`revert` 의 주석은 `run` 이나 `transaction` 직후의 `head` 를 자기 버전으로 기억하라고 했다. 앨리스의 `run` 과 `head` 사이에 밥이 커밋하면 앨리스가 밥의 번호를 기억한다. 그 번호로 `revert` 하면 앨리스의 본문은 남고 밥의 제목이 되돌아간다.

## 원인

주석이 틀렸다. `head` 는 파일에 하나이고, `run` 이 커밋한 뒤에는 다른 연결이 바꿀 수 있다. 쓰는 `transaction` 의 `fn` 안에서는 쓰기 잠금을 잡고 있어서, 쓴 뒤에 읽은 `head` 가 그 `transaction` 이 만드는 버전이다(adv-04).

## 수정

코드는 고치지 않았다. `revert` 의 계약 주석, README 의 예, DESIGN.md 를 고쳤다. 자기 버전의 번호는 `db.transaction(() => { db.run(...); return db.head; })` 로 얻는다.

## 남은 것

이 안내도 모자랐다(adv-86). 그 뒤에 `History.lastWrite` 를 넣어서, 앱이 `head` 로 번호를 얻지 않게 했다.
