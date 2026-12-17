// 설계 문서의 위험 항목을 확인하는 시나리오. `bun proto/risks.mjs`, `node proto/risks.mjs`.

import { openMemory, install, track, replayTrigger, write, goto, compress, headOf, WEAK } from './lib.mjs';

let failed = 0;
const ok = (label, pass, detail = '') => { if (!pass) failed++; console.log(`${pass ? '통과' : '실패'}  ${label}${detail ? `  ${detail}` : ''}`); };
const versions = (db) => db.all('SELECT id FROM _h_versions ORDER BY id').map((v) => v.id);
const merged = (db) => db.all('SELECT l.version, l.op, l.pk, l.changes FROM _h_log l JOIN _h_versions v ON v.id = l.version WHERE v.merged ORDER BY l.id').map((l) => `v${l.version} ${l.op}${l.pk} ${l.changes}`).join(' | ');
const tree = (db) => db.all('SELECT id, parent FROM _h_versions ORDER BY id').map((v) => `${v.id}<-${v.parent}`).join(' ');

/** 지금 있는 모든 버전의 내용을 저장한다. */
function record(db, dump) {
    const head = headOf(db), want = new Map();
    for (const v of versions(db)) { goto(db, v); want.set(v, dump()); }
    goto(db, head);
    return want;
}

/** 남은 버전의 모든 쌍 사이를 이동해서 저장해 둔 내용과 비교한다. 틀린 횟수를 돌려준다. */
function verify(db, dump, want) {
    const head = headOf(db), vs = versions(db);
    let bad = 0;
    for (const a of vs) for (const b of vs) {
        try {
            goto(db, a);
            goto(db, b);
            if (dump() !== want.get(b)) { bad++; console.log(`    ${a} -> ${b} 불일치: ${dump()} / 기대 ${want.get(b)}`); }
        }
        catch (err) { bad++; console.log(`    ${a} -> ${b} 오류: ${err.message}`); }
    }
    goto(db, head);
    return bad;
}

// ---- 1. 사용자 트리거

{
    console.log('\n[1] 사용자 트리거');
    const db = await openMemory();
    db.exec(`
        CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, owner TEXT);
        CREATE TABLE stats (id INTEGER PRIMARY KEY, edits INTEGER);
        CREATE TABLE audit (n INTEGER PRIMARY KEY, what TEXT);
        CREATE VIRTUAL TABLE docs_fts USING fts5 (title);
        INSERT INTO stats VALUES (1, 0);
        -- 기록하는 테이블(stats)과 기록하지 않는 테이블(audit)을 바꾸는 트리거
        CREATE TRIGGER user_count AFTER UPDATE ON docs BEGIN
            UPDATE stats SET edits = edits + 1 WHERE id = 1;
            INSERT INTO audit (what) VALUES ('docs ' || new.id || ' 수정');
        END;
        -- 기록할 수 없는 검색 색인을 맞추는 트리거
        CREATE TRIGGER fts_i AFTER INSERT ON docs BEGIN INSERT INTO docs_fts (rowid, title) VALUES (new.id, new.title); END;
        CREATE TRIGGER fts_d AFTER DELETE ON docs BEGIN DELETE FROM docs_fts WHERE rowid = old.id; END;
        CREATE TRIGGER fts_u AFTER UPDATE ON docs BEGIN UPDATE docs_fts SET rowid = new.id, title = new.title WHERE rowid = old.id; END;
    `);
    install(db);
    track(db, 'docs', { title: WEAK });
    track(db, 'stats', { edits: WEAK });
    for (const name of ['fts_i', 'fts_d', 'fts_u']) replayTrigger(db, name);

    write(db, () => db.run(`INSERT INTO docs VALUES (1, '사과 파이', 'x'), (2, '배 주스', 'x')`)); // 1
    write(db, () => db.run(`UPDATE docs SET title = '사과 주스' WHERE id = 1`)); // 2
    write(db, () => db.run(`UPDATE docs SET owner = 'y' WHERE id = 2`)); // 3: 경계
    write(db, () => db.run(`UPDATE docs SET title = '포도 주스' WHERE id = 2`)); // 4
    write(db, () => db.run(`DELETE FROM docs WHERE id = 1`)); // 5
    write(db, () => db.run(`UPDATE docs SET title = '포도 젤리' WHERE id = 2`)); // 6
    const auditRows = db.get('SELECT count(*) AS n FROM audit').n;
    const triggersBefore = JSON.stringify(db.all(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`));

    const dump = () => JSON.stringify([db.all('SELECT * FROM docs ORDER BY id'), db.all('SELECT * FROM stats')]);
    const ftsInSync = () => JSON.stringify(db.all('SELECT rowid AS id, title FROM docs_fts ORDER BY rowid')) === JSON.stringify(db.all('SELECT id, title FROM docs ORDER BY id'));
    const want = record(db, dump);
    ok('되돌리면 stats.edits 가 그 버전의 값이다', verify(db, dump, want) === 0, `(버전 ${versions(db).length}개의 모든 쌍)`);
    ok('이동해도 audit 에 행이 늘지 않는다', db.get('SELECT count(*) AS n FROM audit').n === auditRows, `(${auditRows}행)`);
    let sync = true;
    for (const v of versions(db)) { goto(db, v); sync &&= ftsInSync(); }
    goto(db, 2);
    const hit = db.all(`SELECT rowid AS id FROM docs_fts WHERE docs_fts MATCH '사과'`).map((r) => r.id).join(',');
    ok('이동 중에도 실행하는 트리거가 검색 색인을 맞춘다', sync && hit === '1', `(버전 2 에서 '사과' 검색 -> 행 ${hit})`);
    goto(db, 6);
    ok('이동 뒤 트리거 정의가 그대로다', JSON.stringify(db.all(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)) === triggersBefore);
    write(db, () => db.run(`UPDATE docs SET title = '포도 잼' WHERE id = 2`)); // 7
    ok('이동 뒤에도 사용자 트리거가 평소처럼 동작한다', db.get('SELECT edits FROM stats').edits === 5 && db.get('SELECT count(*) AS n FROM audit').n === auditRows + 1);

    want.set(7, dump());
    compress(db, 1);
    sync = true;
    const bad = verify(db, dump, want);
    for (const v of versions(db)) { goto(db, v); sync &&= ftsInSync(); }
    ok('압축 뒤에도 값과 검색 색인이 맞다', bad === 0 && sync, `(${tree(db)})`);
}

// ---- 2. 합친 버전을 적용할 때의 제약 위반

{
    console.log('\n[2] UNIQUE 맞바꾸기');
    const db = await openMemory();
    db.exec(`CREATE TABLE seats (id INTEGER PRIMARY KEY, name TEXT, slot INTEGER UNIQUE, owner TEXT)`);
    install(db);
    track(db, 'seats', { id: WEAK, slot: WEAK, name: WEAK });
    const w = (...sqls) => write(db, () => { for (const s of sqls) db.run(s); });
    w(`INSERT INTO seats VALUES (1, 'A', 1, 'x'), (2, 'B', 2, 'x'), (3, 'C', 3, 'x')`); // 1
    w(`UPDATE seats SET owner = 'y' WHERE id = 1`); // 2: 경계
    w(`UPDATE seats SET slot = 99 WHERE id = 1`, `UPDATE seats SET slot = 1 WHERE id = 2`, `UPDATE seats SET slot = 2 WHERE id = 1`); // 3: 맞바꾸기
    w(`UPDATE seats SET name = 'A2' WHERE id = 1`); // 4
    w(`DELETE FROM seats WHERE id = 3`); // 5: slot 3 을 비운다
    w(`UPDATE seats SET slot = 3 WHERE id = 2`); // 6: 다른 행이 그 값을 쓴다
    w(`INSERT INTO seats VALUES (4, 'D', 1, 'x')`); // 7: 2번 행이 쓰던 값으로 새 행
    const dump = () => JSON.stringify(db.all('SELECT * FROM seats ORDER BY id'));
    const want = record(db, dump);
    compress(db, 1);
    console.log('    합친 기록:', merged(db));
    ok('UNIQUE 값을 맞바꾼 버전을 합친 뒤에도 이동한다', verify(db, dump, want) === 0, `(${tree(db)})`);
}

{
    console.log('\n[2b] 기본 키 변경');
    const db = await openMemory();
    db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, owner TEXT)`);
    install(db);
    track(db, 't', { id: WEAK, v: WEAK });
    const w = (...sqls) => write(db, () => { for (const s of sqls) db.run(s); });
    w(`INSERT INTO t VALUES (1, 'a', 'x'), (5, 'e', 'x')`); // 1
    w(`UPDATE t SET owner = 'y' WHERE id = 1`); // 2: 경계
    w(`UPDATE t SET id = 2 WHERE id = 1`); // 3
    w(`UPDATE t SET v = 'b' WHERE id = 2`); // 4
    w(`INSERT INTO t VALUES (1, 'new', 'x')`); // 5: 비운 키로 새 행
    w(`UPDATE t SET id = 9 WHERE id = 5`, `UPDATE t SET id = 5 WHERE id = 2`, `UPDATE t SET id = 2 WHERE id = 9`); // 6: 키 맞바꾸기
    w(`DELETE FROM t WHERE id = 1`); // 7: 이 묶음에서 넣은 행을 지운다
    w(`UPDATE t SET v = 'c' WHERE id = 5`); // 8
    const dump = () => JSON.stringify(db.all('SELECT * FROM t ORDER BY id'));
    const want = record(db, dump);
    compress(db, 1);
    console.log('    합친 기록:', merged(db));
    ok('기본 키를 바꾼 버전을 합친 뒤에도 값이 정확하다', verify(db, dump, want) === 0, `(${tree(db)})`);
}

// ---- 3. BLOB

{
    console.log('\n[3] BLOB');
    const db = await openMemory();
    db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, name TEXT, data BLOB, owner TEXT)`);
    install(db);
    track(db, 'files', { name: WEAK, data: WEAK });
    const w = (...sqls) => write(db, () => { for (const s of sqls) db.run(s); });
    w(`INSERT INTO files VALUES (1, 'a', x'00ff10', 'x'), (2, 'b', NULL, 'x'), (3, 'c', '{"$b":0}', 'x')`); // 1: 3번은 표시와 같은 모양의 글
    w(`UPDATE files SET owner = 'y' WHERE id = 1`); // 2: 경계
    w(`UPDATE files SET data = x'aabb' WHERE id = 1`); // 3: BLOB -> BLOB
    w(`UPDATE files SET data = x'01' WHERE id = 2`); // 4: NULL -> BLOB
    w(`UPDATE files SET data = '글' WHERE id = 1`); // 5: BLOB -> 글
    w(`UPDATE files SET data = x'00ff10' WHERE id = 1`, `UPDATE files SET name = 'a2' WHERE id = 1`); // 6
    w(`DELETE FROM files WHERE id = 2`); // 7
    w(`UPDATE files SET owner = 'z' WHERE id = 3`); // 8: 경계
    w(`UPDATE files SET data = zeroblob(100000) WHERE id = 3`); // 9
    w(`UPDATE files SET data = randomblob(100000) WHERE id = 3`); // 10
    w(`UPDATE files SET data = x'' WHERE id = 3`); // 11: 빈 BLOB
    const dump = () => JSON.stringify(db.all('SELECT id, name, typeof(data) AS t, hex(data) AS h, owner FROM files ORDER BY id'));
    const want = record(db, dump);
    const size = () => db.get(`SELECT (SELECT coalesce(sum(length(value)), 0) FROM _h_blobs) AS blobs, (SELECT sum(length(changes)) FROM _h_log) AS json`);
    const before = size();
    ok('BLOB 이 있는 버전 사이를 이동한다', verify(db, dump, want) === 0, `(버전 ${versions(db).length}개의 모든 쌍)`);
    ok('표시와 같은 모양의 글은 글로 남는다', db.get(`SELECT typeof(data) AS t, data FROM files WHERE id = 3`) && (goto(db, 1), db.get(`SELECT typeof(data) AS t FROM files WHERE id = 3`).t === 'text'));
    goto(db, 11);
    // 기록에 나온 BLOB 값의 길이를 모두 더하면 400015 바이트다. 같은 값이 한 기록의 새 값과 다음 기록의 이전 값으로 두 번 나온다.
    // hex 로 JSON 에 넣었다면 800030 바이트가 든다.
    ok('BLOB 을 늘리지 않고 저장한다', before.blobs === 400015, `(_h_blobs ${before.blobs} 바이트, JSON ${before.json} 바이트)`);
    compress(db, 1);
    const after = size();
    ok('압축 뒤에도 이동한다', verify(db, dump, want) === 0, `(${tree(db)}, _h_blobs ${before.blobs} -> ${after.blobs} 바이트)`);
    ok('가리키는 기록이 없는 BLOB 이 남지 않는다', db.get('SELECT count(*) AS n FROM _h_blobs WHERE log NOT IN (SELECT id FROM _h_log)').n === 0);
    console.log('    합친 기록:', merged(db));
}

{
    console.log('\n[3b] BLOB 기본 키');
    const db = await openMemory();
    db.exec(`CREATE TABLE k (id BLOB PRIMARY KEY, v TEXT, owner TEXT)`);
    install(db);
    track(db, 'k', { id: WEAK, v: WEAK });
    const w = (...sqls) => write(db, () => { for (const s of sqls) db.run(s); });
    w(`INSERT INTO k VALUES (x'01', 'a', 'x'), (x'00112233445566778899aabbccddeeff', 'u', 'x'), ('01', '글 키', 'x')`); // 1: x'01' 은 JSONB 로도 읽힌다
    w(`UPDATE k SET owner = 'y' WHERE id = x'01'`); // 2: 경계
    w(`UPDATE k SET v = 'b' WHERE id = x'01'`); // 3
    w(`UPDATE k SET id = x'02' WHERE id = x'01'`); // 4: 키 변경
    w(`UPDATE k SET v = 'c' WHERE id = x'02'`); // 5
    w(`DELETE FROM k WHERE id = x'00112233445566778899aabbccddeeff'`); // 6
    w(`UPDATE k SET v = 'd' WHERE id = x'02'`); // 7
    const dump = () => JSON.stringify(db.all('SELECT typeof(id) AS t, hex(id) AS id, v, owner FROM k ORDER BY 1, 2'));
    const want = record(db, dump);
    ok('BLOB 기본 키로 쓰고 이동한다', verify(db, dump, want) === 0, `(pk 예: ${db.get('SELECT pk FROM _h_log WHERE id = 1').pk})`);
    compress(db, 1);
    console.log('    합친 기록:', merged(db));
    ok('압축 뒤에도 이동한다', verify(db, dump, want) === 0, `(${tree(db)})`);
}

console.log(failed === 0 ? '\n모두 통과' : `\n실패 ${failed}건`);
process.exitCode = failed === 0 ? 0 : 1;
