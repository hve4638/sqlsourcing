# adv-54: bun 에서 매개변수의 getter 가 두 번 실행된다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts 의 'one save consumes one queued draft with a %s parameter' |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '%s 매개변수의 값을 한 번만 읽는다' |

## 지적

매개변수가 getter 다. 읽을 때마다 대기 중인 초안 first, second 를 차례로 돌려준다. `bun:sqlite` 에서 UPDATE 를 한 번 실행하면 대기열이 비고 second 가 저장된다. 이름 매개변수 객체의 getter 와 `params` 배열 원소의 getter 가 같은 결과다. 같은 getter 를 `bun:sqlite` 에 직접 넘기면 한 번만 실행되어 first 가 저장된다. `node:sqlite` 와 `better-sqlite3` 어댑터도 한 번이다.

## 원인

adv-51 과 adv-53 의 보정은 값이 U+FEFF 로 시작하는지 보려고 값을 먼저 읽었다. 고칠 값이 없으면 넘겨받은 배열과 객체를 그대로 bun 에 전달했고, bun 이 값을 한 번 더 읽었다. 보통의 ASCII 값도 두 번 읽혔다.

## 수정

어댑터가 값을 한 번 읽어서 새 배열과 새 객체로 옮기고, 그것을 bun 에 넘긴다(`src/drivers.ts`). bun 이 읽는 것은 이미 읽어 둔 값이다. bun 이 첫 문자를 떼지 않는 판이면 예전처럼 넘겨받은 것을 그대로 전달한다. 쓰기 한 번의 시간은 메모리 DB 에서 33 µs 로 전과 같다.

## 남은 것

이 수정은 객체를 `Object.entries` 로 복사했고, 그래서 읽는 속성이 bun 과 달라졌다. adv-55 에서 Proxy 로 바꿨다.
