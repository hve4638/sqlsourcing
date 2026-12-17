# adv-45: 옵션의 label 을 읽다가 오류가 나면 transaction 안에 갇힌다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '옵션을 읽다가 던져도 다음 호출이 정상이다' |

## 지적

`run` 에 넘긴 `options.label` 이 읽을 때 오류를 던지는 속성이다. 그 `run` 은 실패하고 데이터는 그대로다. 그런데 오류를 잡은 뒤에 `undo()` 를 부르면 "transaction 안에서는 undo 를 쓸 수 없다"는 오류가 난다. 같은 오류를 `transaction` 의 함수 안에서 던지면 그 뒤의 `undo()` 는 정상이다.

## 원인

adv-43 에서 `transaction` 을 다시 쓰면서, `transaction` 안에 있다는 표시를 켠 다음 줄에서 `options.label` 을 읽었다. 표시를 끄는 `try/finally` 는 그다음 줄부터였다. `label` 을 읽다가 던지면 표시가 켜진 채로 남았다.

## 수정

`options.label` 을 트랜잭션을 열기 전에 읽는다. 표시는 `try` 바로 앞에서 켠다(`src/history.ts`).
