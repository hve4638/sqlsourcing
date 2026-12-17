// 이동, 쓰기, 압축 도중에 프로세스가 죽어도 DB 가 "하기 전" 또는 "한 뒤" 상태인지 확인한다.
// 자식 프로세스가 N 번째 SQL 문장 직전에 스스로 SIGKILL 로 죽는다. N 을 1 부터 끝까지 늘린다.
// `bun proto/crash.mjs`, `node proto/crash.mjs`

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, install, track, replayTrigger, write, goto, compress, headOf, WEAK } from './lib.mjs';

const actions = {
    goto: (db, target) => goto(db, target),
    write: (db) => write(db, () => {
        db.run(`UPDATE docs SET title = '죽기 전 수정' WHERE id = 2`);
        db.run(`INSERT INTO files VALUES (9, x'c0ffee')`);
        db.run(`DELETE FROM docs WHERE id = 3`);
    }),
    compress: (db) => compress(db, 1),
};

/** 사용자 테이블, 트리거 정의, 기록 테이블을 모두 담는다. 시각(at)은 실행마다 달라서 뺀다. */
function dump(db) {
    return JSON.stringify([
        db.all('SELECT * FROM docs ORDER BY id'),
        db.all('SELECT * FROM stats'),
        db.all('SELECT count(*) AS n FROM audit'),
        db.all('SELECT rowid AS id, title FROM docs_fts ORDER BY rowid'),
        db.all('SELECT id, hex(data) AS h FROM files ORDER BY id'),
        db.all(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'docs_fts_%' ORDER BY name`),
        db.all('SELECT id, parent, kind, merged FROM _h_versions ORDER BY id'),
        db.all('SELECT * FROM _h_log ORDER BY id'),
        db.all('SELECT log, col, side, hex(value) AS h FROM _h_blobs ORDER BY 1, 2, 3'),
        db.all('SELECT * FROM _h_meta ORDER BY key'),
        db.all('SELECT * FROM _h_state'),
    ]);
}

// ---- 자식: 행동을 하다가 N 번째 문장 직전에 죽는다.

if (process.argv[2] === 'child') {
    const [, , , path, action, target, n] = process.argv;
    const db = await open(path);
    db.exec('PRAGMA recursive_triggers = ON; PRAGMA foreign_keys = ON');
    let count = 0;
    for (const name of ['exec', 'run', 'get', 'all']) {
        const real = db[name];
        db[name] = (...args) => {
            if (++count === Number(n)) { process.kill(process.pid, 'SIGKILL'); for (;;); }
            return real(...args);
        };
    }
    actions[action](db, Number(target));
    process.exit(0);
}

// ---- 부모

async function build(path, wal) {
    const db = await open(path);
    if (wal) db.exec('PRAGMA journal_mode = WAL');
    db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT UNIQUE, owner TEXT);
        CREATE TABLE stats (id INTEGER PRIMARY KEY, edits INTEGER);
        CREATE TABLE audit (n INTEGER PRIMARY KEY, what TEXT);
        CREATE TABLE files (id INTEGER PRIMARY KEY, data BLOB);
        CREATE VIRTUAL TABLE docs_fts USING fts5 (title);
        INSERT INTO stats VALUES (1, 0);
        CREATE TRIGGER user_count AFTER UPDATE ON docs BEGIN
            UPDATE stats SET edits = edits + 1 WHERE id = 1;
            INSERT INTO audit (what) VALUES ('docs ' || new.id || ' 수정');
        END;
        CREATE TRIGGER fts_i AFTER INSERT ON docs BEGIN INSERT INTO docs_fts (rowid, title) VALUES (new.id, new.title); END;
        CREATE TRIGGER fts_d AFTER DELETE ON docs BEGIN DELETE FROM docs_fts WHERE rowid = old.id; END;
        CREATE TRIGGER fts_u AFTER UPDATE ON docs BEGIN UPDATE docs_fts SET rowid = new.id, title = new.title WHERE rowid = old.id; END;
    `);
    install(db);
    track(db, 'docs', { title: WEAK });
    track(db, 'stats', { edits: WEAK });
    track(db, 'files', { data: WEAK });
    for (const name of ['fts_i', 'fts_d', 'fts_u']) replayTrigger(db, name);
    const w = (...sqls) => write(db, () => { for (const s of sqls) db.run(s); });
    w(`INSERT INTO docs VALUES (1, '가', 'x'), (2, '나', 'x'), (3, '다', 'x')`);
    w(`UPDATE docs SET owner = 'y' WHERE id = 1`);
    w(`UPDATE docs SET title = '임시' WHERE id = 1`, `UPDATE docs SET title = '가' WHERE id = 2`, `UPDATE docs SET title = '나' WHERE id = 1`); // 제목 맞바꾸기
    w(`INSERT INTO files VALUES (1, x'00ff')`);
    w(`UPDATE files SET data = x'aabbcc' WHERE id = 1`);
    compress(db, 1); // 합친 버전을 만든다
    const oldTip = headOf(db);
    goto(db, db.get('SELECT min(id) AS v FROM _h_versions').v);
    w(`UPDATE docs SET title = '갈래 1' WHERE id = 3`); // 새 가지
    w(`UPDATE docs SET title = '갈래 2' WHERE id = 3`);
    w(`UPDATE files SET data = x'01' WHERE id = 1`, `DELETE FROM files WHERE id = 1`);
    // WAL 에서는 내용이 -wal 파일에 있을 수 있다. 본 파일만 복사하므로 먼저 본 파일로 옮긴다.
    if (wal) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    return oldTip;
}

async function scenario(dir, wal, action) {
    const base = join(dir, `base-${wal}.db`), work = join(dir, 'work.db'), ref = join(dir, 'ref.db');
    const clean = (path) => { for (const ext of ['', '-journal', '-wal', '-shm']) rmSync(path + ext, { force: true }); };
    clean(base);
    const target = await build(base, wal);

    // 죽지 않고 끝까지 했을 때의 상태
    clean(ref);
    copyFileSync(base, ref);
    let db = await open(ref);
    db.exec('PRAGMA recursive_triggers = ON; PRAGMA foreign_keys = ON');
    const before = dump(db);
    actions[action](db, target);
    const after = dump(db);
    db.close();
    if (before === after) throw new Error(`${action}: 행동이 아무것도 바꾸지 않는다`);

    const result = { killed: 0, before: 0, after: 0, hot: 0, bad: 0 };
    const self = fileURLToPath(import.meta.url);
    for (let n = 1; ; n++) {
        clean(work);
        copyFileSync(base, work);
        const child = spawnSync(process.execPath, [...(typeof Bun === 'undefined' ? ['--no-warnings'] : []), self, 'child', work, action, String(target), String(n)]);
        const killed = child.signal === 'SIGKILL';
        if (!killed && child.status !== 0) throw new Error(`자식이 실패했다: ${child.stderr}`);
        if (existsSync(`${work}-journal`)) result.hot++;

        db = await open(work);
        db.exec('PRAGMA recursive_triggers = ON; PRAGMA foreign_keys = ON');
        const state = dump(db);
        const sound = db.get('PRAGMA integrity_check').integrity_check === 'ok';
        // 다시 열고 나서도 평소처럼 쓸 수 있어야 한다.
        let usable = true;
        try { goto(db, target); goto(db, db.get('SELECT min(id) AS v FROM _h_versions').v); }
        catch (err) { usable = false; console.log(`    n=${n}: 다시 연 뒤 이동 실패: ${err.message}`); }
        db.close();

        if (killed) result.killed++;
        if (state === before && sound && usable) result.before++;
        else if (state === after && sound && usable) result.after++;
        else { result.bad++; console.log(`    n=${n}: 하기 전도 한 뒤도 아닌 상태 (integrity ${sound})`); }
        if (!killed) break;
    }
    return result;
}

const dir = mkdtempSync(join(tmpdir(), 'h-crash-'));
let bad = 0;
for (const wal of [false, true]) {
    for (const action of ['goto', 'write', 'compress']) {
        const r = await scenario(dir, wal, action);
        bad += r.bad;
        console.log(`${r.bad === 0 ? '통과' : '실패'}  ${wal ? 'WAL   ' : '저널  '} ${action.padEnd(8)} 죽인 지점 ${String(r.killed).padStart(3)}곳 -> 하기 전 ${r.before}, 한 뒤 ${r.after}, 그 밖 ${r.bad}${wal ? '' : ` (남은 저널로 복구 ${r.hot}번)`}`);
    }
}
rmSync(dir, { recursive: true, force: true });
console.log(bad === 0 ? '모두 통과' : `실패 ${bad}건`);
process.exitCode = bad === 0 ? 0 : 1;
