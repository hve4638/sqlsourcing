# 검토에서 나온 지적

검토자가 재현 테스트와 함께 보고한 지적을 하나씩 적는다. 파일 하나가 지적 하나다.

- `red`: 2026-12-01 에 단일 연결의 동작을 검토했다.
- `adversarial`: 2026-12-02 에 여러 연결의 동시 편집을 검토했다.

adv-74 부터 adv-80 까지는 결함이 아닌 설계 사례다. 2026-12-03 에 사용자가 기능으로 넣기로 정해서 구현했다.

adv-81 부터는 그 기능들을 2026-12-03 에 검토한 지적이다.

같은 날 사용자가 두 가지를 권고했다. 지적마다 특수한 조건을 덧붙이지 않는다. 라이브러리가 할 일과 앱이 할 일을 구별한다. 그 뒤의 처리는 이 기준을 따랐고, 앞의 수정 중 일부(adv-82, adv-88)를 되돌렸다.

회귀 테스트는 지금 `_moved-tests/` 에 있다. 테스트를 `src/` 로 되돌리면 경로가 바뀐다.

| 번호 | 지적 | 결과 |
|---|---|---|
| [red-01](red-01-nocase-change.md) | NOCASE 열에서 대소문자만 바꾼 수정이 기록되지 않는다 | 고침 |
| [red-02](red-02-nested-transaction-promise.md) | 안쪽 transaction 이 Promise 를 돌려줘도 거부하지 않는다 | 고침 |
| [red-03](red-03-node-adapter-type.md) | README 의 node:sqlite 예제가 타입 검사를 통과하지 못한다 | 고침 |
| [red-04](red-04-external-redo.md) | 밖의 쓰기가 만든 새 가지로 다시 실행이 가지 않는다 | 고침 |
| [red-05](red-05-real-precision.md) | 실수 값이 되돌리기와 다시 실행을 거치면 자리수를 잃는다 | 고침 |
| [red-06](red-06-table-named-l.md) | 이름이 l 인 테이블은 되돌릴 수 없다 | 고침 |
| [red-07](red-07-column-named-constructor.md) | 열 이름이 constructor 면 첫 쓰기가 실패한다 | 고침 |
| [red-08](red-08-compressed-replay-trigger.md) | 압축한 뒤에는 등록한 수정 트리거가 실행되지 않는다 | 고침 |
| [red-09](red-09-null-primary-key.md) | 기본 키가 NULL 인 행은 되돌릴 수 없다 | 고침 |
| [red-10](red-10-upgrade-trigger.md) | 라이브러리를 올려도 예전 기록 트리거가 그대로 남는다 | 고침 |
| [red-11](red-11-concurrent-migration.md) | 두 연결이 동시에 열면 마이그레이션이 두 번 적용된다 | 고침 |
| [red-12](red-12-async-migration.md) | 비동기 마이그레이션이 끝나기 전에 커밋된다 | 고침 |
| [red-13](red-13-table-trigger-same-name.md) | 테이블과 이름이 같은 트리거가 있으면 track 이 실패한다 | 고침 |
| [red-14](red-14-trigger-order.md) | 사용자 트리거가 같은 행을 고치면 두 번째 되돌리기가 실패한다 | 고침 |
| [red-15](red-15-safe-integers.md) | 드라이버가 정수를 bigint 로 주면 되돌리기가 실패한다 | 고침 |
| [red-16](red-16-compression-age.md) | 시계가 뒤로 가면 olderThan 보다 최근인 버전이 압축으로 사라진다 | 고침 |
| [red-17](red-17-trigger-table-case.md) | 트리거가 ON DOCS 로 적혀 있으면 이동 중에 떼어지지 않는다 | 고침 |
| [red-18](red-18-json-text.md) | JSON 함수가 만든 글이 되돌리기와 다시 실행 뒤에 NULL 이 된다 | 고침 |
| [red-19](red-19-wide-table.md) | 열이 251개 이상인 테이블은 track 할 수 없다 | 고침 |
| [red-20](red-20-temp-trigger.md) | TEMP 트리거가 이동 중에 떼어지지 않는다 | 고침. 한 가지 경우는 제약으로 남음 |
| [red-21](red-21-last-insert-rowid.md) | 라이브러리의 내부 INSERT 가 last_insert_rowid() 를 바꾼다 | 고침 |
| [red-22](red-22-changes-function.md) | run 뒤에 읽은 SQL changes() 가 앱의 문장을 가리키지 않는다 | 고치지 않고 계약으로 정함 |
| [adv-01](adv-01-lost-update.md) | 두 연결이 같은 문서를 차례로 저장하면 앞의 편집이 사라진다 | 고치지 않고 계약으로 정함 |
| [adv-02](adv-02-head-read-separately.md) | head 와 본문을 따로 읽으면 오래된 쓰기가 통과한다 | 문서를 고침 |
| [adv-03](adv-03-value-compare-collation.md) | 읽었던 값과 비교하는 조건이 NOCASE 열에서 틀린다 | 문서를 고침 |
| [adv-04](adv-04-head-after-write.md) | transaction 안에서 쓴 뒤에 읽은 head 가 쓰기 전의 값이다 | 고침 |
| [adv-05](adv-05-nul-truncation.md) | node:sqlite 가 U+0000 이 든 글을 잘라서 돌려준다 | 고치지 않고 문서에 조건을 적음 |
| [adv-06](adv-06-rollback-ends-transaction.md) | SQLite 가 끝낸 트랜잭션 뒤의 쓰기가 되돌려지지 않는다 | 고침 |
| [adv-07](adv-07-snapshot-before-final-write.md) | transaction 도중에 읽은 스냅샷이 그 버전의 최종 내용이 아니다 | 고치지 않고 계약으로 정함 |
| [adv-08](adv-08-temp-table-shadow.md) | 같은 이름의 TEMP 테이블이 있는 연결에서 되돌리면 TEMP 테이블이 바뀐다 | 고침 |
| [adv-09](adv-09-untracked-foreign-key.md) | 되돌리기가 기록하지 않는 테이블과의 외래 키를 어긴다 | 고침 |
| [adv-10](adv-10-generated-foreign-key-column.md) | 외래 키가 가리키는 생성 열이 바뀌는 이동은 검사하지 않는다 | 고침 |
| [adv-11](adv-11-rowid-after-failed-move.md) | 실패한 이동이 last_insert_rowid() 를 바꾼다 | 고침 |
| [adv-12](adv-12-redo-after-compress.md) | 압축이 갈림길에서 다시 실행이 고르는 가지를 바꾼다 | 고침 |
| [adv-13](adv-13-replay-trigger-replace.md) | 등록한 수정 트리거가 안에서 REPLACE 를 쓰면 이동이 실패한다 | 고침 |
| [adv-14](adv-14-temp-trigger-same-name.md) | 등록한 트리거와 이름이 같은 TEMP 트리거가 이동 중에 실행된다 | 고침 |
| [adv-15](adv-15-compress-twice.md) | 같은 압축을 두 번 하면 keep 변경의 경계가 사라진다 | 고침 |
| [adv-16](adv-16-foreign-key-off-history.md) | 외래 키를 끈 연결이 남긴 위반 상태로 되돌아간다 | 고치지 않고 계약으로 정함 |
| [adv-17](adv-17-non-ascii-table-case.md) | ASCII 가 아닌 글자의 대소문자만 다른 테이블을 같은 테이블로 본다 | 고침 |
| [adv-18](adv-18-format-number.md) | 등급 표시 줄을 쓰는데 기록 형식 번호가 그대로다 | 고침 |
| [adv-19](adv-19-bulk-compress.md) | 기록이 십만 줄을 넘는 버전을 압축하면 실패한다 | 고침. 고치는 중에 이동의 속도 결함을 함께 찾아서 고침 |
| [adv-20](adv-20-primary-key-collation.md) | 기본 키의 정렬 규칙이 열과 다르면 이동이 두 행을 고른다 | 고침 |
| [adv-21](adv-21-replay-trigger-foreign-key.md) | 등록한 트리거가 고친 테이블의 외래 키를 이동이 검사하지 않는다 | 고침 |
| [adv-22](adv-22-replay-trigger-temp-queue.md) | 등록한 트리거의 변경이 TEMP 테이블을 거치면 외래 키 검사에서 빠진다 | 고침 |
| [adv-23](adv-23-invalid-utf8-text.md) | UTF-8 이 아닌 바이트가 든 글이 압축 뒤에 다른 값으로 돌아온다 | 고침 |
| [adv-24](adv-24-invalid-utf8-key-change.md) | 키를 UTF-8 이 아닌 글로 바꾼 버전을 압축하면 다른 행과 섞인다 | 고침 |
| [adv-25](adv-25-replay-trigger-fail.md) | 등록한 트리거가 거부한 수정이 합친 버전에서는 일부만 적용된 채로 커밋된다 | 고침 |
| [adv-26](adv-26-replay-trigger-unique-conflict.md) | 등록한 트리거가 고치는 테이블의 충돌을 합친 버전이 삭제와 추가로 덮는다 | 고침 |
| [adv-27](adv-27-compressed-unique-policy.md) | UNIQUE 제약의 충돌 처리가 IGNORE 나 ROLLBACK 이면 합친 버전으로 이동하지 못한다 | 고침 |
| [adv-28](adv-28-async-unhandled-rejection.md) | 거부한 비동기 함수의 Promise 가 처리되지 않은 거부로 남는다 | 고침 |
| [adv-29](adv-29-phantom-version.md) | 읽기만 하는 transaction 안에서 versions() 가 곧 사라질 버전을 돌려준다 | 고침 |
| [adv-30](adv-30-nul-in-label.md) | U+0000 이 든 label 과 저장점 이름이 node:sqlite 에서 잘려서 돌아온다 | 고침 |
| [adv-31](adv-31-label-encoding.md) | label 과 저장점 이름이 UTF-16 DB 에서 깨지고, U+FEFF 로 시작하면 그 문자가 사라진다 | 고침. UTF-16 DB 의 한 가지 경우는 제약으로 남음 |
| [adv-32](adv-32-rowid-after-open.md) | openHistory 가 last_insert_rowid() 를 바꾼다 | 고침 |
| [adv-33](adv-33-comma-in-column-name.md) | 열 이름에 쉼표가 있으면 맞바꾼 버전을 합친 뒤에 이동하지 못한다 | 고침 |
| [adv-34](adv-34-temp-trigger-on-temp-table.md) | 같은 이름의 TEMP 테이블에 건 TEMP 트리거를 이동 중에 뗀다 | 고침 |
| [adv-35](adv-35-temp-trigger-header-parse.md) | 열 이름이 begin 이면 main 에 건 TEMP 트리거를 떼지 못한다 | 고침 |
| [adv-36](adv-36-full-column-names.md) | 결과 열 이름에 테이블 이름을 붙이는 설정을 켜면 head 가 NaN 이 된다 | 고침 |
| [adv-37](adv-37-lone-surrogate-name.md) | savePoint 가 돌려준 이름과 저장된 이름이 다르다 | 고침 |
| [adv-38](adv-38-grade-column-case.md) | 열 이름의 대소문자만 바꿔도 keep 등급이 사라진다 | 고침 |
| [adv-39](adv-39-proto-column-grade.md) | 이름이 __proto__ 인 열에 준 등급이 저장되지 않는다 | 고침 |
| [adv-40](adv-40-rollback-error-masked.md) | 등록한 트리거의 RAISE(ROLLBACK) 오류가 합친 버전에서는 다른 오류로 바뀐다 | 고침 |
| [adv-41](adv-41-index-name-quote.md) | 식 색인의 이름에 작은따옴표나 줄바꿈이 있으면 맞바꾼 버전을 합친 뒤에 이동하지 못한다 | 고침 |
| [adv-42](adv-42-read-transaction-writes.md) | 읽기만 하는 transaction 이 파일을 바꾼다 | 고침 |
| [adv-43](adv-43-changes-inside-transaction.md) | transaction 안의 첫 run 에서 changes() 가 라이브러리의 문장을 가리킨다 | 고침 |
| [adv-44](adv-44-temp-sqlite-sequence.md) | AUTOINCREMENT TEMP 테이블이 있으면 transaction 안의 head 가 틀린다 | 고침 |
| [adv-45](adv-45-label-getter-throws.md) | 옵션의 label 을 읽다가 오류가 나면 transaction 안에 갇힌다 | 고침 |
| [adv-46](adv-46-temp-trigger-on-attached.md) | 붙인 DB 의 같은 이름 테이블에 건 TEMP 트리거를 이동 중에 뗀다 | 고침 |
| [adv-47](adv-47-large-rowid-number.md) | run 이 돌려준 lastInsertRowid 가 2^53 보다 큰 값에서 정확하지 않다 | 고치지 않고 계약으로 정함 |
| [adv-48](adv-48-value-compare-type.md) | 읽었던 값과 비교하는 조건이 정수와 실수를 구별하지 못한다 | 문서를 고침 |
| [adv-49](adv-49-value-compare-blob.md) | CAST 로 하는 값 비교가 글과 BLOB 을 구별하지 못한다 | 문서를 고침 |
| [adv-50](adv-50-pragma-table-name.md) | 이름이 pragma_table_xinfo 인 테이블이 있으면 track 과 이동이 실패한다 | 고침. json_each 는 제약으로 남음 |
| [adv-51](adv-51-bun-bom-parameter.md) | bun 에서 이름이 U+FEFF 로 시작하는 열의 실수 값이 압축 뒤에 사라진다 | 고침 |
| [adv-52](adv-52-hold-table-column-limit.md) | 열이 2000 개인 테이블에서 압축한 버전을 되돌리면 실패한다 | 고침 |
| [adv-53](adv-53-bun-bom-named-parameter.md) | bun 에서 이름 매개변수로 넘긴 U+FEFF 로 시작하는 값은 첫 문자가 빠진다 | 고침 |
| [adv-54](adv-54-bun-parameter-read-twice.md) | bun 에서 매개변수의 getter 가 두 번 실행된다 | 고침 |
| [adv-55](adv-55-bun-named-object-property-set.md) | bun 어댑터가 이름 매개변수 객체에서 읽는 속성이 bun 과 다르다 | 고침 |
| [adv-56](adv-56-utf16-lossy-text.md) | UTF-16 DB 에서 U+FFFF 가 든 글이 되돌린 뒤에 U+FFFD 가 된다 | 고침 |
| [adv-57](adv-57-utf16-lossy-text-across-versions.md) | SQLite 판이 다른 두 연결이 UTF-16 파일을 함께 쓰면 U+FFFF 가 U+FFFD 가 된다 | 고침 |
| [adv-58](adv-58-utf16-lossy-names.md) | UTF-16 DB 에서 label 과 저장점 이름의 U+FFFE, U+FFFF 가 U+FFFD 가 된다 | 고침 |
| [adv-59](adv-59-open-takes-write-lock.md) | 다른 연결이 쓰는 중이면 최신인 파일도 열리지 않는다 | 고침 |
| [adv-60](adv-60-open-writes-temp-table.md) | 읽기만 하는 연결(query_only)로는 최신인 파일도 열리지 않는다 | 고침 |
| [adv-61](adv-61-bun-stale-result-columns.md) | bun 에서 열이 추가된 뒤에도 SELECT * 가 예전 열만 돌려준다 | 고침 |
| [adv-62](adv-62-bun-stale-result-names.md) | bun 에서 열 이름이 바뀐 뒤에도 같은 문장이 예전 이름으로 행을 돌려준다 | 고침 |
| [adv-63](adv-63-remove-save-point-skips-external.md) | removeSavePoint 는 외부 변경을 버전으로 묶지 않는다 | 고침 |
| [adv-64](adv-64-compress-signed-zero.md) | 압축한 뒤에 되돌리면 0.0 이 있던 자리에 -0.0 이 남는다 | 고침 |
| [adv-65](adv-65-bun-stale-bindings.md) | bun 에서 값 없이 실행한 문장에 앞선 실행의 값이 들어간다 | 고침 |
| [adv-66](adv-66-wide-primary-key.md) | 기본 키 열이 497개를 넘는 테이블은 기록하거나 되돌릴 수 없다 | 고침 |
| [adv-67](adv-67-key-array-argument-limit.md) | 기본 키 열이 1001개인 테이블은 기록할 수 없다 | 고침 |
| [adv-68](adv-68-update-from-column-limit.md) | 2000열 테이블의 모든 열을 기본 키까지 고친 수정은 되돌릴 수 없다 | 고침 |
| [adv-69](adv-69-stale-changes-after-ddl.md) | 행을 바꾸지 않은 문장의 run 이 앞선 문장의 changes 를 돌려준다 | 고침 |
| [adv-70](adv-70-changes-after-internal-writes.md) | FTS5 테이블을 만드는 문장의 run 이 changes 1 을 돌려준다 | 고침 |
| [adv-71](adv-71-changes-zero-after-empty-statement.md) | 앞에 빈 문장이 있는 UPDATE 가 성공해도 changes 가 0 이다 | 고침 |
| [adv-72](adv-72-changes-mixed-with-getter-writes.md) | 매개변수의 getter 가 실행한 INSERT 가 WITH SELECT 의 changes 에 섞인다 | 고치지 않고 계약으로 정함 |
| [adv-73](adv-73-table-named-like-index-message.md) | 이름이 index '2026' 인 테이블에서 압축한 UNIQUE 값 교환을 되돌리지 못한다 | 고침 |
| [adv-74](adv-74-shared-undo-is-global.md) | 공유 페이지에서 한 사용자의 undo 가 다른 사용자의 편집을 되돌린다 | 기능을 추가함(revert) |
| [adv-75](adv-75-history-preview-moves-live-document.md) | 한 사용자가 과거를 보는 동안의 저장이 현재 줄기에서 벗어난다 | 기능을 추가함(view) |
| [adv-76](adv-76-cell-level-conflict-check.md) | 같은 행의 다른 셀을 고친 두 편집은 셀별 조건으로 둘 다 남는다 | 기능을 추가함(base) |
| [adv-77](adv-77-history-list-reads-everything.md) | 버전이 3만 개인 파일에서 최근 50건을 보여 주는 데 90 ms 가 걸린다 | 기능을 추가함(versions 의 범위) |
| [adv-78](adv-78-compress-blocks-writers.md) | 버전 3만 개를 압축하는 0.7초 동안 다른 사용자의 저장이 기다리거나 실패한다 | 기능을 추가함(maxChanges). 번호는 문서에 적음 |
| [adv-79](adv-79-save-points-have-no-owner.md) | 저장점에 주인이 없어서 다른 사용자가 지울 수 있다 | 문서를 고침 |
| [adv-80](adv-80-finding-an-edit-needs-goto.md) | 다른 가지에 있는 편집을 찾으려면 문서를 그 버전으로 옮겨 봐야 한다 | 기능을 추가함(view, changes) |
| [adv-81](adv-81-revert-replace-deletes-other-row.md) | UNIQUE ON CONFLICT REPLACE 테이블에서 revert 가 다른 사용자의 행을 지운다 | 고침 |
| [adv-82](adv-82-saved-version-absorbs-parent.md) | 저장점으로 지킨 버전이 압축 뒤에 앞의 버전의 변경까지 담는다 | 고침. revert 가 합친 버전을 거부함 |
| [adv-83](adv-83-changes-across-compression.md) | changes 가 읽는 도중에 다른 연결이 압축하면 기본 키가 빠진 결과를 돌려준다 | 고침 |
| [adv-84](adv-84-head-after-run-is-not-mine.md) | run 이 끝난 뒤에 읽은 head 는 다른 사용자의 버전일 수 있다 | 문서를 고침 |
| [adv-85](adv-85-view-shows-replayed-tables-in-the-past.md) | view 안에서 등록한 트리거가 맞추는 테이블은 과거의 내용으로 보인다 | 문서를 고침 |
| [adv-86](adv-86-unchanged-save-returns-previous-version.md) | 값이 그대로인 저장 뒤에 transaction 안에서 읽은 head 는 앞의 버전이다 | 기능을 추가함(lastWrite) |
| [adv-87](adv-87-versions-path-across-compression.md) | versions 의 pathTo 가 읽는 도중에 압축이 끼면 빈 목록을 돌려준다 | 고침 |
| [adv-88](adv-88-empty-revert-returns-another-authors-version.md) | 취소할 변경이 없는 revert 가 다른 사용자의 버전 번호를 돌려준다 | 고침. 그 경우가 없어짐 |
| [adv-89](adv-89-save-point-names-current-head.md) | 쓰기 뒤에 만든 저장점이 다른 사용자의 버전에 붙는다 | 설계 사례. 문서를 고침 |
| [adv-90](adv-90-version-time-is-transaction-start.md) | 오래 걸린 transaction 의 버전이 커밋되자마자 olderThan 보다 오래된 것이 된다 | 고침 |
| [adv-91](adv-91-last-write-kept-after-rejected-options.md) | 잘못된 옵션으로 거부된 쓰기 뒤에 lastWrite 가 앞의 값으로 남는다 | 고침 |
| [adv-92](adv-92-conflict-cell-not-recoverable-after-compression.md) | 거부된 쓰기가 어느 셀에서 겹쳤는지는 압축 뒤에 알아낼 수 없다 | 설계 사례. 계약에 범위를 적음 |
| [adv-93](adv-93-base-ignores-rows-the-write-did-not-touch.md) | 고른 행 중 하나가 지워진 뒤의 여러 행 수정은 base 를 줘도 남은 행만 고친다 | 설계 사례. 계약에 범위를 적음 |
| [adv-94](adv-94-compress-budget-does-not-bound-scan.md) | maxChanges 를 줘도 합칠 버전을 고르는 시간은 줄지 않는다 | 수정함. 남은 범위는 계약에 적음 |
| [adv-95](adv-95-budgeted-scan-drops-the-version-it-stopped-at.md) | 한도를 준 압축이 걸러진 버전 뒤의 합칠 수 있는 버전을 놓치고 0 을 돌려준다 | 수정함 |
| [adv-96](adv-96-changes-has-one-element-per-row-operation.md) | changes 는 행마다가 아니고 행을 바꾼 연산마다 원소 하나를 준다 | 계약의 문구를 고침 |
| [adv-97](adv-97-view-shows-a-temporary-external-version.md) | 묶이지 않은 외부 쓰기가 있으면 view 안의 버전 목록에 곧 사라질 번호가 보인다 | 수정함 |
