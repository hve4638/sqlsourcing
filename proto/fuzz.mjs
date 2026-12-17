// 무작위 쓰기와 압축으로 "남은 버전은 항상 정확하다"를 확인한다.
// `bun proto/fuzz.mjs [횟수]`, `node proto/fuzz.mjs [횟수]`

import { openMemory, install, track, write, goto, compress, headOf, WEAK, KEEP } from './lib.mjs';

function rng(seed) {
    return () => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const versions = (db) => db.all('SELECT id FROM _h_versions ORDER BY id').map((v) => v.id);

async function run(seed) {
    const rand = rng(seed);
    const int = (n) => Math.floor(rand() * n);
    const pick = (list) => list[int(list.length)];
    const db = await openMemory();
    db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE items (id INTEGER PRIMARY KEY, slot INTEGER UNIQUE, body TEXT, data BLOB, score REAL, owner TEXT, status TEXT);
        CREATE TABLE notes (item INTEGER REFERENCES items (id) ON DELETE CASCADE ON UPDATE CASCADE, n INTEGER, text TEXT, PRIMARY KEY (item, n));
        CREATE TABLE tags (id PRIMARY KEY, label TEXT) WITHOUT ROWID;
    `);
    install(db);
    track(db, 'items', { id: WEAK, slot: WEAK, body: WEAK, data: WEAK, score: WEAK, status: KEEP });
    track(db, 'notes', { item: WEAK, n: WEAK, text: WEAK });
    track(db, 'tags', { id: WEAK, label: WEAK });

    const k = () => 1 + int(6);
    const value = () => pick([`'글${int(4)}'`, `x'${int(256).toString(16).padStart(2, '0')}'`, 'NULL', `${int(3)}.0`, `${int(3)}`]);
    // 기본 키로 쓸 값. x'01' 과 x'02' 는 JSONB 로도 읽히는 BLOB 이다. 글 '01' 과 정수 1 은 BLOB 과 다른 키다.
    const tag = () => pick([`x'01'`, `x'02'`, `x'00112233445566778899aabbccddeeff'`, `x''`, `'01'`, `1`, `'{"$b":"01"}'`]);
    const ops = [
        () => `INSERT INTO tags VALUES (${tag()}, 'l${int(3)}')`,
        () => `INSERT OR REPLACE INTO tags VALUES (${tag()}, 'l${int(3)}')`,
        () => `UPDATE tags SET label = 'l${int(4)}' WHERE id = ${tag()}`,
        () => `UPDATE tags SET id = ${tag()} WHERE id = ${tag()}`,
        () => `DELETE FROM tags WHERE id = ${tag()}`,
        () => `INSERT INTO items VALUES (${k()}, ${k()}, 'b${int(3)}', ${value()}, ${int(3)}.5, 'o', 's')`,
        () => `INSERT OR REPLACE INTO items VALUES (${k()}, ${k()}, 'r${int(3)}', ${value()}, 1.0, 'o', 's')`,
        () => `UPDATE items SET body = 'b${int(4)}' WHERE id = ${k()}`,
        () => `UPDATE items SET data = ${value()}, score = ${int(3)}.0 WHERE id = ${k()}`,
        () => `UPDATE items SET slot = ${k()} WHERE id = ${k()}`,
        () => `UPDATE items SET id = ${k()} WHERE id = ${k()}`,
        () => `UPDATE items SET owner = 'o${int(3)}' WHERE id = ${k()}`,
        () => `UPDATE items SET status = 's${int(3)}' WHERE id = ${k()}`,
        () => `UPDATE items SET slot = slot + 10`,
        () => `UPDATE items SET slot = slot - 10 WHERE slot > 10`,
        () => `DELETE FROM items WHERE id = ${k()}`,
        () => `INSERT INTO notes VALUES (${k()}, ${int(3)}, 't${int(3)}')`,
        () => `UPDATE notes SET text = 't${int(4)}' WHERE item = ${k()}`,
        () => `UPDATE notes SET n = n + 1 WHERE item = ${k()} AND n = ${int(3)}`,
        () => `DELETE FROM notes WHERE item = ${k()} AND n = ${int(3)}`,
    ];
    const dump = () => JSON.stringify([
        db.all('SELECT id, slot, body, typeof(data) AS dt, hex(data) AS dh, typeof(score) AS st, score, owner, status FROM items ORDER BY id'),
        db.all('SELECT * FROM notes ORDER BY item, n'),
        db.all('SELECT typeof(id) AS t, hex(id) AS h, label FROM tags ORDER BY 1, 2'),
    ]);
    const want = new Map();
    const stats = { writes: 0, checks: 0, absorbed: 0 };

    const step = () => {
        // 가끔 옛 버전으로 가서 가지를 만든다.
        if (rand() < 0.08 && want.size > 1) goto(db, pick(versions(db)));
        const head = headOf(db);
        try {
            // 문장 1~3개를 버전 하나로 쓴다. 제약에 걸리면 통째로 되돌아간다.
            write(db, () => { for (let i = 1 + int(3); i > 0; i--) db.run(pick(ops)()); });
        }
        catch { return; }
        if (headOf(db) !== head) { want.set(headOf(db), dump()); stats.writes++; }
    };
    const verify = (label) => {
        const vs = versions(db), head = headOf(db);
        for (const a of vs) {
            // 모든 버전을 head 에서, 그리고 무작위 버전 하나에서 간다.
            for (const from of [head, pick(vs)]) {
                goto(db, from);
                goto(db, a);
                stats.checks++;
                if (dump() !== want.get(a)) throw new Error(`seed ${seed} ${label}: ${from} -> ${a} 불일치\n  실제 ${dump()}\n  기대 ${want.get(a)}`);
            }
        }
        goto(db, head);
        const orphans = db.get('SELECT count(*) AS n FROM _h_blobs WHERE log NOT IN (SELECT id FROM _h_log)').n;
        if (orphans) throw new Error(`seed ${seed} ${label}: 주인 없는 BLOB ${orphans}개`);
    };

    const squeeze = (level, label) => {
        const before = versions(db).length;
        compress(db, level);
        stats.absorbed += before - versions(db).length;
        verify(label);
    };
    for (let i = 0; i < 40; i++) step();
    verify('압축 전');
    squeeze(1, '약한 압축');
    for (let i = 0; i < 20; i++) step(); // 압축한 기록 위에 더 쓴다
    squeeze(1, '약한 압축 2');
    squeeze(2, '강한 압축');
    db.close();
    return stats;
}

const count = Number(process.argv[2] ?? 200);
const first = Number(process.argv[3] ?? 1);
const total = { writes: 0, checks: 0, absorbed: 0 };
try {
    for (let seed = first; seed < first + count; seed++) {
        const started = Date.now();
        const s = await run(seed);
        if (process.env.FUZZ_SLOW && Date.now() - started > Number(process.env.FUZZ_SLOW)) console.log(`  seed ${seed}: ${Date.now() - started} ms, 버전 ${s.writes}개`);
        for (const key of Object.keys(total)) total[key] += s[key];
    }
    console.log(`통과: ${count}회, 버전 ${total.writes}개 중 ${total.absorbed}개를 합침, 이동 뒤 비교 ${total.checks}번`);
}
catch (err) {
    console.log(`실패: ${err.message}`);
    process.exitCode = 1;
}
