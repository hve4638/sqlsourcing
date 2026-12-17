# red-04: 밖의 쓰기가 만든 새 가지로 다시 실행이 가지 않는다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/external-redo.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '라이브러리 밖에서 한 쓰기는 다음 쓰기 때 버전 하나로 묶인다' |

## 지적

되돌린 뒤에 다른 연결이 라이브러리를 거치지 않고 INSERT 한다. 그 쓰기가 버전이 된 뒤에 갈림길로 돌아가서 `redo()` 를 부르면 새 가지가 아닌 옛 가지로 간다.

## 원인

되돌릴 때 부모 버전에 남기는 다시 실행 표시를, 밖의 쓰기를 버전으로 묶는 `absorbExternal` 이 지우지 않았다. `run` 이 만든 버전은 지웠다.

## 수정

표시를 지우는 일을 `clearRedo` 로 뽑아서 `absorbExternal` 과 `transaction` 이 함께 쓴다(`src/versions.ts`, `src/history.ts`).
