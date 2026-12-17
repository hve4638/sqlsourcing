# adv-36: 결과 열 이름에 테이블 이름을 붙이는 설정을 켜면 head 가 NaN 이 된다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/concurrent-document-edit.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '결과 열 이름에 테이블 이름을 붙이는 설정에서도 동작한다 (%s)' |

## 지적

연결에서 `PRAGMA short_column_names = OFF` 와 `PRAGMA full_column_names = ON` 을 실행한다. 그 연결의 `head` 가 NaN 이 되고 `versions()` 의 id 도 NaN 이 된다. 앱의 조회는 `docs.body` 라는 이름으로 정상이다. 보고자는 이 설정을 미리 켠 연결을 처음 열면 10초 넘게 끝나지 않는다는 것도 확인했다.

## 원인

이 설정을 켜면 `SELECT value FROM _h_meta` 의 결과 열 이름이 `value` 가 아닌 `_h_meta.value` 가 된다. 라이브러리는 조회 결과를 열 이름으로 읽으므로 모든 값이 undefined 가 되었다. 처음 여는 경우에는 적용한 마이그레이션 수가 NaN 이 되어서, 비교가 모두 거짓이 되고 마이그레이션의 반복이 끝나지 않았다.

## 수정

`openHistory` 가 감싼 연결이 라이브러리의 조회 결과에서 열 이름의 `테이블.` 을 뗀다(`src/sql.ts` 의 `unqualify`). 라이브러리의 문장에는 이름에 점이 든 열이 없어서 마지막 점 뒤를 이름으로 쓴다. 모든 조회 문장에 `AS` 를 붙이는 방법은 문장이 60개쯤 되고 새 문장에서 빠뜨리기 쉬워서 쓰지 않았다. 앱이 `get`, `all`, 마이그레이션의 `m.get`, `m.all` 로 읽는 결과는 건드리지 않고 설정대로 돌려준다(`appReads`). 마이그레이션 수를 읽지 못하면 반복하지 않고 `HistoryError` 를 던지게 했다(`src/migrate.ts`).
