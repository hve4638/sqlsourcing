// 설계 검증용 시제품의 기본 시나리오. 라이브러리 코드가 아니다.
// `bun proto/history-proto.mjs`, `node proto/history-proto.mjs` 둘 다 같은 결과를 낸다.

import { openMemory, install, track, write, goto, compress, WEAK, KEEP } from './lib.mjs';

// ---- 시나리오

const db = await openMemory();
db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT, author TEXT, status TEXT, score REAL);
    CREATE TABLE comments (id TEXT PRIMARY KEY, doc_id INTEGER REFERENCES docs (id) ON DELETE CASCADE, text TEXT);
`);
install(db);
track(db, 'docs', { title: WEAK, body: WEAK, score: WEAK, status: KEEP });
track(db, 'comments', { text: WEAK });

const w = (sql) => write(db, () => db.run(sql));
w(`INSERT INTO docs VALUES (1, '인사', '안', 'A', 'draft', 1.0)`); // 1
w(`UPDATE docs SET body = '안녕' WHERE id = 1`); // 2
w(`INSERT INTO docs VALUES (2, '메모', '하', 'B', 'draft', NULL)`); // 3
w(`UPDATE docs SET body = '안녕하' WHERE id = 1`); // 4
w(`UPDATE docs SET author = 'C' WHERE id = 2`); // 5: 작성자, 약한 압축 경계
w(`UPDATE docs SET body = '안녕하세', score = 2.5 WHERE id = 1`); // 6
w(`UPDATE docs SET body = '안녕하세요', title = '인사말', score = 1.0 WHERE id = 1`); // 7
write(db, () => { // 8: 두 문장을 버전 하나로
    db.run(`INSERT INTO comments VALUES ('c1', 1, '좋아요')`);
    db.run(`INSERT INTO comments VALUES ('c2', 1, '굿')`);
});
w(`UPDATE docs SET status = 'done' WHERE id = 1`); // 9: 강한 압축 경계
w(`UPDATE docs SET body = body || '!'`); // 10: 여러 행
w(`DELETE FROM docs WHERE id = 1`); // 11: 댓글 연쇄 삭제
w(`INSERT OR REPLACE INTO docs VALUES (2, '메모2', '새로', 'B', 'draft', NULL)`); // 12
w(`INSERT INTO docs VALUES (2, 'x', '덮어씀', 'B', 'draft', NULL) ON CONFLICT (id) DO UPDATE SET body = excluded.body`); // 13
db.run(`UPDATE docs SET body = '밖에서' WHERE id = 2`); // 라이브러리 밖의 쓰기
goto(db, 4); // 밖의 쓰기를 14 로 묶은 뒤 4 로 이동
w(`UPDATE docs SET body = '갈래' WHERE id = 1`); // 15: 4 에서 갈라진 가지
goto(db, 14);

const show = (label) => console.log(label, db.all('SELECT id, parent, kind FROM _h_versions ORDER BY id').map((v) => `${v.id}<-${v.parent}${v.kind === 'external' ? '(밖)' : ''}`).join(' '));
const dump = () => JSON.stringify([db.all('SELECT * FROM docs ORDER BY id'), db.all('SELECT * FROM comments ORDER BY id')]);
const logCount = () => db.get('SELECT count(*) AS n FROM _h_log').n;

console.log('REPLACE 기록(12):', db.all('SELECT op, changes FROM _h_log WHERE version = 12').map((l) => l.op).join(','));
console.log('연쇄 삭제 기록(11):', db.all('SELECT tbl, op FROM _h_log WHERE version = 11').map((l) => `${l.tbl}.${l.op}`).join(','));

const expected = new Map();
for (const { id: v } of db.all('SELECT id FROM _h_versions')) {
    goto(db, v);
    expected.set(v, dump());
}
goto(db, 14);

function check(label) {
    let bad = 0;
    for (const { id: v } of db.all('SELECT id FROM _h_versions')) {
        goto(db, v);
        if (dump() !== expected.get(v)) { bad++; console.log('  불일치:', v, dump(), expected.get(v)); }
    }
    goto(db, 14);
    console.log(`${label}: 기록 ${logCount()}행, 남은 버전 모두 정확함 = ${bad === 0}`);
}

show('압축 전  ');
console.log(`압축 전: 기록 ${logCount()}행`);
compress(db, 1);
show('약한 압축');
check('약한 압축');
compress(db, 2);
show('강한 압축');
check('강한 압축');
console.log('합친 버전 14:', db.all('SELECT op, changes FROM _h_log WHERE version = 14').map((l) => `${l.op} ${l.changes}`).join(' | '));
console.log('합친 버전 7 :', db.all('SELECT op, changes FROM _h_log WHERE version = 7').map((l) => `${l.op} ${l.changes}`).join(' | '));
