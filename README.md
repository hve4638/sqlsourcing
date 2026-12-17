# sqlsourcing

SQLite 를 평소처럼 SQL 로 읽고 쓰면, 기록하도록 등록한 테이블의 모든 변경이 버전으로 기록된다. 되돌리기, 다시 실행, 가지, 기록 압축을 쓸 수 있다.

`bun:sqlite`, `node:sqlite`, `better-sqlite3` 에서 동작한다. 설계와 검증 내용은 [DESIGN.md](./DESIGN.md) 에 있다.

## 사용

```ts
import { Database } from 'bun:sqlite';
import { openHistory, bunSqlite } from 'sqlsourcing';

const db = openHistory(bunSqlite(new Database('app.db')), {
    migrations: [
        (m) => {
            m.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT, author TEXT)`);
            m.track('docs', { body: 'weak', author: 'keep' });
        },
    ],
});

db.run('INSERT INTO docs (title, body) VALUES (?, ?)', ['인사', '안']);          // 버전 하나
db.run('UPDATE docs SET body = ? WHERE id = ?', ['안녕', 1], { label: '본문' });
db.transaction(() => {                                                          // 여러 문장을 버전 하나로
    db.run('UPDATE docs SET title = ? WHERE id = ?', ['인사말', 1]);
    db.run('UPDATE docs SET author = ? WHERE id = ?', ['김', 1]);
});
db.all('SELECT title, body FROM docs WHERE author = ?', ['김']);                 // 읽기는 SQLite 그대로

db.undo();
db.redo();
db.goto(2);            // 아무 버전으로나. 여기서 쓰면 새 가지가 된다.
db.savePoint('초안');
db.compress('weak');   // 이어진 버전을 합쳐 기록을 줄인다
```

여러 사용자가 한 파일을 고치는 앱을 위한 기능이다.

```ts
db.versions({ last: 50 });                        // 최근 50개만 읽는다
db.changes(12);                                   // 버전 12 가 바꾼 행과 이전 값, 새 값
db.view(12, () => db.all('SELECT * FROM docs'));  // 현재 위치를 옮기지 않고 버전 12 의 내용을 읽는다

// 읽을 때의 head 를 base 로 넘긴다. 그 뒤에 다른 버전이 같은 행의 같은 열을 바꿨으면 ConflictError 다.
const { base, doc } = db.transaction(() => ({ base: db.head, doc: db.get('SELECT * FROM docs WHERE id = ?', [1]) }));
db.run('UPDATE docs SET title = ? WHERE id = ?', ['새 제목', 1], { base });

db.run('UPDATE docs SET body = ? WHERE id = ?', ['내 편집', 1]);
const mine = db.lastWrite;              // 방금 쓰기가 만든 버전. 바뀐 것이 없어서 버전이 생기지 않았으면 null
if (mine !== null) db.revert(mine);     // 그 버전의 변경만 취소한다. 뒤의 버전들이 한 변경은 남는다.

while (db.compress('strong', { maxChanges: 2000 }) > 0);   // 쓰기 잠금을 짧게 잡도록 나눠서 압축한다
```

다른 런타임에서는 어댑터만 바꾼다.

```ts
import { DatabaseSync } from 'node:sqlite';
openHistory(nodeSqlite(new DatabaseSync('app.db')), { migrations });

import Database from 'better-sqlite3';
openHistory(betterSqlite3(new Database('app.db')), { migrations });
```

## 알아 둘 것

- 테이블을 만들고 고치는 일은 `migrations` 에서만 한다. 마이그레이션 함수와 `transaction` 에 넘기는 함수는 동기 함수여야 한다. 목록의 순서가 적용 순서이고, 배포한 항목은 고치지 않는다. 마이그레이션보다 앞의 버전으로는 돌아갈 수 없다.
- 기록할 테이블은 `m.track` 으로 등록한다. 기본 키가 있어야 한다. 기본 키 값이 NULL 이거나 실수(REAL)인 행을 쓰면 SQL 오류로 실패한다.
- 열 등급은 압축에만 쓰인다. `weak` 열만 바뀐 버전은 약한 압축에서 앞 버전과 합쳐진다. `keep` 열이 바뀐 버전은 강한 압축에서도 남는다. 압축 뒤에 남은 버전의 내용은 압축 전과 완전히 같다.
- 쓰기는 `run` 과 `transaction` 으로 한다. `INSERT ... RETURNING` 은 `transaction` 안에서 `all` 로 쓴다.
- 기록하는 테이블에 직접 만든 트리거는 되돌리기 중에 실행되지 않는다. 검색 색인처럼 기록할 수 없는 테이블을 맞추는 트리거는 `m.replayTrigger` 로 등록한다.
- `foreign_keys` 는 드라이버마다 기본값이 다르다. 필요하면 연결을 넘기기 전에 `PRAGMA foreign_keys = ON` 을 실행한다.
- 이름이 `_h_` 로 시작하는 테이블과 트리거는 라이브러리가 쓴다.
- 라이브러리는 버전이 누구의 것인지 모른다. 사용자별 되돌리기, 충돌한 쓰기의 처리, 압축 시점은 앱이 정한다.
- `undo`, `redo`, `goto` 는 파일의 내용을 옮긴다. 같은 파일을 연 모든 연결이 그 내용을 본다. 과거를 보기만 하려면 `view` 를 쓰고, 한 사용자의 편집만 되돌리려면 `revert` 를 쓴다.
- 압축으로 합쳐진 버전의 번호는 사라지고, 번호가 남은 버전도 앞의 버전들을 흡수할 수 있다(`merged`). `revert` 는 합친 버전을 취소하지 않는다. 최근의 편집을 취소할 수 있게 두려면 `compress` 에 `olderThan` 을 준다. 그보다 최근인 버전은 사라지지도 않고 합쳐지지도 않는다.

## 개발

```
pnpm install
pnpm test          # node:sqlite, better-sqlite3
pnpm test:bun      # bun:sqlite
pnpm typecheck
pnpm build
```

`FUZZ_ROUNDS=150` 으로 무작위 시험 횟수를 늘리고, `CRASH_STEP=1` 로 강제 종료 시험을 모든 문장 앞에서 한다.
