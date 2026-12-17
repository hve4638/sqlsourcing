# adv-03: 읽었던 값과 비교하는 조건이 NOCASE 열에서 틀린다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 문서를 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '두 연결: 오래된 내용으로 저장하는 쓰기를 앱이 막을 수 있고, 현재 위치는 파일에 하나다' |

## 지적

`body TEXT COLLATE NOCASE` 열에서 A 가 `middle` 을 `MIDDLE` 로 고친다. B 의 `WHERE body IS ?` 에 예전 값 `middle` 을 넣어도 맞는다고 나와서 B 의 쓰기가 통과한다.

## 원인

adv-01 에서 문서에 적은 예시 `body IS ?` 는 열의 정렬 규칙으로 비교한다. red-01 과 같은 원인이다.

## 수정

예시를 `body COLLATE BINARY IS ?` 로 바꿨다.

## 남은 것

고치는 중에 하나를 더 찾았다. 1씩 늘리는 개정 번호 열은 조건으로 쓸 수 없다. 되돌리면 번호도 돌아가고, 그 뒤에 새 가지를 쓰면 같은 번호가 다른 내용에 붙는다. adv-01 의 답에서 개정 번호 열을 써도 된다고 한 것은 틀렸고, 문서에 쓰지 말라고 적었다.
