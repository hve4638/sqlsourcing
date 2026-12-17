# adv-63: removeSavePoint 는 외부 변경을 버전으로 묶지 않는다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/external-redo.test.ts 의 'removing a save point publishes a pending external edit on the next write' |
| 회귀 테스트 | _moved-tests/api.test.ts 의 '저장점을 지울 때도 연결을 직접 써서 생긴 변경을 버전으로 묶는다' |

## 지적

연결 A 가 저장점을 만든다. 라이브러리를 거치지 않는 연결 B 가 기록하는 테이블에 한 행을 넣고 커밋한다. A 가 `removeSavePoint` 를 부르면 저장점은 없어지고 SELECT 는 넣은 행을 읽는데, `head` 는 그대로고 `versions()` 에는 마이그레이션 버전만 있다. 이어서 `savePoint` 를 부르면 그때 외부 변경의 버전이 나타난다. 데이터는 그대로고, 외부 변경이 목록에 나타나는 시점이 문서와 다르다.

## 원인

`removeSavePoint` 만 트랜잭션 안에서 DELETE 하나를 실행했다. 다른 쓰기(`transaction`, `savePoint`, 이동, 압축, 마이그레이션)는 모두 먼저 `absorbExternal` 로 번호 없는 기록을 버전으로 묶는다. 문서에는 외부 변경을 다음 쓰기나 이동 앞에서 묶는다고 적혀 있다.

## 수정

`removeSavePoint` 도 DELETE 앞에서 `absorbExternal` 을 부른다(`src/history.ts`). 버전 행을 넣으므로 `keepRowid` 로 감싸서 앱의 `last_insert_rowid()` 를 지킨다. 없는 저장점 번호를 넘겨도 외부 변경은 묶인다.
