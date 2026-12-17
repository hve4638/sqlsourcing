# red-16: 시계가 뒤로 가면 olderThan 보다 최근인 버전이 압축으로 사라진다

| | |
|---|---|
| 보고 | red, 2026-12-01 |
| 결과 | 고침 |
| 보고자의 재현 테스트 | src/compression-age.test.ts |
| 회귀 테스트 | _moved-tests/compress.test.ts 의 '시계가 뒤로 가도 olderThan 보다 최근인 버전은 사라지지 않는다' |

## 지적

부모 버전의 시각이 2000, 자식의 시각이 1000 이다. 시각 2200 에 `olderThan: 500` 으로 압축하면 200ms 전에 만든 부모가 사라진다.

## 원인

`olderThan` 을 흡수하는 쪽(자식)의 시각으로만 검사했다. 시계가 뒤로 조정되면 자식의 시각이 부모보다 이를 수 있다.

## 수정

합쳐지는 두 버전의 시각을 모두 검사한다(`src/compress.ts`). `CompressOptions.olderThan` 의 계약에도 그렇게 적었다.
