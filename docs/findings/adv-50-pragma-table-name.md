# adv-50: 이름이 pragma_table_xinfo 인 테이블이 있으면 track 과 이동이 실패한다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침. json_each 는 제약으로 남음 |
| 보고자의 재현 테스트 | src/pragma-table-name.test.ts |
| 회귀 테스트 | _moved-tests/risks.test.ts 의 '이름이 %s 인 테이블이 있어도 동작한다', _moved-tests/migrate.test.ts 의 '이름이 json_each 인 테이블이 있으면 마이그레이션이 실패한다' |

## 지적

앱에 문서와 상관없는 빈 테이블이 하나 있다. 그 이름이 `pragma_table_xinfo` 면 `track('docs')` 가 실패한다. `pragma_foreign_key_list` 면 등록은 되고, 외래 키를 켠 연결에서 `undo()` 가 실패한다. 실제 외래 키는 없다. 다른 이름이면 정상이다.

## 원인

라이브러리가 스키마를 `FROM pragma_table_xinfo(...)` 와 `FROM pragma_foreign_key_list(...)` 로 읽었다. SQLite 는 그 자리에서 같은 이름의 테이블을 먼저 찾고, 테이블이 있으면 "is not a function" 으로 실패한다.

## 수정

두 곳을 PRAGMA 문장으로 바꿨다(`src/schema.ts` 의 `columns`, `src/move.ts` 의 `checkForeignKeys`). PRAGMA 문장은 테이블 이름과 겹치지 않는다. 외래 키는 테이블마다 문장을 실행해야 해서, 정의에 REFERENCES 가 있는 테이블만 읽는다. 외래 키를 켠 연결의 되돌리기 속도는 그대로다(0.4 ~ 0.6ms).

## 남은 것

고치면서 같은 종류를 하나 더 확인했다. 이동과 압축은 기록의 JSON 을 `json_each` 로 읽는다. 이름이 `json_each` 인 테이블이 있으면 쓰기는 되는데 되돌리기와 압축이 실패한다. `json_each` 를 쓰지 않고 JSON 의 키를 읽는 방법을 찾지 못해서 제약으로 정했다. 기록하는 테이블이 있는 파일에 그 이름의 테이블이나 뷰가 있으면 마이그레이션이 `HistoryError` 로 실패한다. 연결에 그 이름의 TEMP 테이블을 만든 경우는 이동과 압축이 SQLite 의 오류로 실패한다. 데이터는 바뀌지 않는다.
