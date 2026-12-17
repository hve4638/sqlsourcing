# adv-31: label 과 저장점 이름이 UTF-16 DB 에서 깨지고, U+FEFF 로 시작하면 그 문자가 사라진다

| | |
|---|---|
| 보고 | adversarial, 2026-12-02 |
| 결과 | 고침. UTF-16 DB 의 한 가지 경우는 제약으로 남음 |
| 보고자의 재현 테스트 | src/history-text-encoding.test.ts |
| 회귀 테스트 | _moved-tests/api.test.ts 의 'label 과 저장점 이름은 넘긴 글 그대로 돌아온다 (%s)' (UTF-8, UTF-16le, UTF-16be) |

## 지적

세 경우다. `PRAGMA encoding` 이 UTF-16le 나 UTF-16be 인 DB 에서는 `draft` 같은 이름도 `savePoints()` 와 `versions()` 에서 글자마다 U+0000 이 붙어서 온다. UTF-8 DB 에서 이름의 첫 문자가 U+FEFF 면 그 문자가 빠진 채로 온다.

## 원인

adv-30 의 수정이 글을 `CAST(... AS BLOB)` 으로 읽어서 JS 에서 UTF-8 로 풀었다. `CAST` 는 DB 의 인코딩 그대로의 바이트를 돌려주므로 UTF-16 DB 에서는 틀린다. 그리고 `TextDecoder` 는 기본 설정에서 맨 앞의 U+FEFF 를 바이트 순서 표시로 보고 뗀다. 고치는 중에 원인을 하나 더 찾았다. `bun:sqlite` 는 글을 묶을 때 첫 문자가 U+FEFF 면 그 문자를 떼고 저장한다. 이 경우는 읽는 방법으로는 고칠 수 없다.

## 수정

읽을 때는 `json_quote(열)` 로 읽어서 `JSON.parse` 로 푼다(`src/history.ts`). JSON 에서는 U+0000 이 `\u0000` 으로 적혀 오고, 인코딩과 상관없이 같은 글이 온다. 쓸 때는 `JSON.stringify` 한 글을 `json_extract(?, '$')` 로 넣는다(`src/sql.ts` 의 `APP_TEXT`, `appText`). 글이 따옴표로 시작해서 드라이버가 첫 문자를 떼지 않는다. U+0000, U+FEFF, 빈 글, 따옴표와 역슬래시, 4바이트 문자를 세 드라이버와 세 인코딩에서 확인했다.

## 남은 것

고치면서 제 테스트 파일 5개(API, 위험 항목, 압축, 마이그레이션, 무작위)를 UTF-16le DB 로 돌려 봤다. UTF-8 바이트를 전제로 쓴 테스트 하나를 빼고 모두 통과했다. 그 과정에서 고치지 못한 경우를 하나 찾았다. UTF-16 DB 에서 짝이 없는 대리 문자처럼 올바른 UTF-16 이 아닌 글은 되돌리면 U+FFFD 가 된다. 기록이 UTF-8 JSON 이어서 SQLite 가 글을 바꾸는 동안 그 문자가 바뀐다. 오류는 나지 않는다. `DESIGN.md` 에 미해결 제약으로 적었다. 앱이 `get` 이나 `run` 으로 직접 다루는 글은 드라이버의 동작 그대로다. `bun:sqlite` 에서 U+FEFF 로 시작하는 글을 매개변수로 넘기면 그 문자가 빠진다.
