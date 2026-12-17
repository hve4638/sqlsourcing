// 설계 검증용 시제품의 기록 장치. 라이브러리 코드가 아니다.
// bun 과 node 에서 같은 코드로 돈다.

// ---- 드라이버 어댑터: 런타임마다 다른 부분은 여기뿐이다.

export const openMemory = () => open(':memory:');

export async function open(path) {
    if (typeof Bun !== 'undefined') {
        const { Database } = await import('bun:sqlite');
        const d = new Database(path);
        return {
            exec: (sql) => d.exec(sql),
            run: (sql, p = []) => d.query(sql).run(...p),
            get: (sql, p = []) => d.query(sql).get(...p) ?? undefined,
            all: (sql, p = []) => d.query(sql).all(...p),
            close: () => d.close(),
        };
    }
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(path);
    return {
        exec: (sql) => d.exec(sql),
        run: (sql, p = []) => d.prepare(sql).run(...p),
        get: (sql, p = []) => { const r = d.prepare(sql).get(...p); return r && { ...r }; },
        all: (sql, p = []) => d.prepare(sql).all(...p).map((r) => ({ ...r })),
        close: () => d.close(),
    };
}

// ---- 기록 장치

export const WEAK = 0, NONE = 1, KEEP = 2;
const id = (name) => `"${name.replaceAll('"', '""')}"`;
const str = (s) => `'${s.replaceAll("'", "''")}'`;

/**
 * 방금 실행한 문장이 직접 바꾼 행 수.
 * run() 이 돌려주는 changes 는 쓰지 않는다. bun:sqlite 는 트리거가 바꾼 행까지 세고 node:sqlite 는 세지 않는다.
 */
const changed = (db) => Number(db.get('SELECT changes() AS n').n);

export function install(db) {
    db.exec(`
        PRAGMA recursive_triggers = ON;
        CREATE TABLE _h_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER, recording INTEGER NOT NULL);
        INSERT INTO _h_state VALUES (1, NULL, 1);
        CREATE TABLE _h_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO _h_meta VALUES ('head', '0');
        CREATE TABLE _h_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, merged INTEGER NOT NULL DEFAULT 0, label TEXT);
        CREATE TABLE _h_tables (tbl TEXT PRIMARY KEY, pk TEXT NOT NULL, cols TEXT NOT NULL);
        CREATE TABLE _h_replay_triggers (name TEXT PRIMARY KEY);
        -- AUTOINCREMENT: 압축이 기록을 지우고 다시 넣어도 예전 id 를 다시 쓰지 않는다. _h_blobs 가 id 로 기록을 가리킨다.
        CREATE TABLE _h_log (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER, tbl TEXT NOT NULL, op TEXT NOT NULL, pk TEXT NOT NULL, grade INTEGER NOT NULL, changes TEXT NOT NULL);
        CREATE INDEX _h_log_version ON _h_log (version);
        CREATE TABLE _h_blobs (log INTEGER NOT NULL, col TEXT NOT NULL, side INTEGER NOT NULL, value BLOB NOT NULL, PRIMARY KEY (log, col, side)) WITHOUT ROWID;
    `);
}

/** 테이블에 기록 트리거를 건다. grades 에 없는 열은 NONE 이다. */
export function track(db, tbl, grades) {
    const cols = db.all('SELECT name, pk FROM pragma_table_xinfo(?) WHERE hidden = 0', [tbl]);
    const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const names = cols.map((c) => c.name);
    const grade = (c) => grades[c] ?? NONE;
    const all = Math.max(...names.map(grade));
    // 기본 키의 BLOB 은 pk 안에 hex 로 적는다. 그대로 넣으면 대부분 오류가 나고, JSONB 로 읽히는 값은 다른 값으로 바뀐다.
    const key = (row) => `json_array(${pk.map((c) => `CASE WHEN typeof(${row}.${id(c)}) = 'blob' THEN json_object('$b', hex(${row}.${id(c)})) ELSE ${row}.${id(c)} END`).join(', ')})`;
    // IS NOT 만 쓰면 정수 0 을 실수 0.0 으로 바꾼 수정을 놓친다. 두 값이 같다고 비교되기 때문이다.
    const differs = (c) => `(old.${id(c)} IS NOT new.${id(c)} OR typeof(old.${id(c)}) <> typeof(new.${id(c)}))`;
    // JSON 은 BLOB 을 담지 못한다. JSON 에는 표시만 남기고 값은 _h_blobs 에 원본 그대로 둔다.
    const enc = (row, c, side) => `CASE WHEN typeof(${row}.${id(c)}) = 'blob' THEN json_object('$b', ${side}) ELSE ${row}.${id(c)} END`;
    // 트리거 안에서는 VALUES 의 column1 같은 이름을 쓸 수 없어서 UNION ALL 로 쓴다.
    const blobs = (rows) => `INSERT INTO _h_blobs SELECT last_insert_rowid(), c, s, v FROM (${rows.map((r, i) => `SELECT ${i === 0 ? `${r[0]} AS c, ${r[1]} AS s, ${r[2]} AS v` : r.join(', ')}`).join(' UNION ALL ')}) WHERE typeof(v) = 'blob';`;
    const insert = `INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES ((SELECT version FROM _h_state), ${str(tbl)}`;
    const on = '(SELECT recording FROM _h_state)';
    db.exec(`
        CREATE TRIGGER ${id(`_h_${tbl}_i`)} AFTER INSERT ON ${id(tbl)} WHEN ${on} BEGIN
            ${insert}, 'i', ${key('new')}, ${all},
                json_object(${names.map((c) => `${str(c)}, json_array(NULL, ${enc('new', c, 1)})`).join(', ')}));
            ${blobs(names.map((c) => [str(c), 1, `new.${id(c)}`]))}
        END;
        CREATE TRIGGER ${id(`_h_${tbl}_u`)} AFTER UPDATE ON ${id(tbl)} WHEN ${on} AND (${names.map(differs).join(' OR ')}) BEGIN
            ${insert}, 'u', ${key('old')},
                max(0, ${names.map((c) => `CASE WHEN ${differs(c)} THEN ${grade(c)} ELSE 0 END`).join(', ')}),
                json_patch('{}', json_object(${names.map((c) => `${str(c)}, CASE WHEN ${differs(c)} THEN json_array(${enc('old', c, 0)}, ${enc('new', c, 1)}) END`).join(', ')})));
            ${blobs(names.flatMap((c) => [[str(c), 0, `CASE WHEN ${differs(c)} THEN old.${id(c)} END`], [str(c), 1, `CASE WHEN ${differs(c)} THEN new.${id(c)} END`]]))}
        END;
        CREATE TRIGGER ${id(`_h_${tbl}_d`)} AFTER DELETE ON ${id(tbl)} WHEN ${on} BEGIN
            ${insert}, 'd', ${key('old')}, ${all},
                json_object(${names.map((c) => `${str(c)}, json_array(${enc('old', c, 0)}, NULL)`).join(', ')}));
            ${blobs(names.map((c) => [str(c), 0, `old.${id(c)}`]))}
        END;
    `);
    db.run('INSERT INTO _h_tables VALUES (?, ?, ?)', [tbl, JSON.stringify(pk), JSON.stringify(names)]);
}

/** 이동 중에도 실행할 사용자 트리거를 등록한다. 기록하지 않는 테이블(검색 색인 등)을 맞추는 트리거에 쓴다. */
export function replayTrigger(db, name) {
    db.run('INSERT INTO _h_replay_triggers VALUES (?)', [name]);
}

export const headOf = (db) => Number(db.get(`SELECT value FROM _h_meta WHERE key = 'head'`).value);
const setHead = (db, v) => db.run(`UPDATE _h_meta SET value = ? WHERE key = 'head'`, [String(v)]);

function newVersion(db, kind, label = null) {
    return Number(db.run('INSERT INTO _h_versions (parent, at, kind, label) VALUES (?, ?, ?, ?)', [headOf(db), Date.now(), kind, label]).lastInsertRowid);
}

/** 라이브러리 밖에서 쓴 변경(version 이 NULL)을 head 위의 새 버전 하나로 묶는다. */
function absorbExternal(db) {
    if (!db.get('SELECT 1 AS x FROM _h_log WHERE version IS NULL')) return;
    const v = newVersion(db, 'external');
    db.run('UPDATE _h_log SET version = ? WHERE version IS NULL', [v]);
    setHead(db, v);
}

/** fn 안의 쓰기를 버전 하나로 묶는다. head 에 자식이 있으면 새 가지가 된다. */
export function write(db, fn, label) {
    db.exec('BEGIN IMMEDIATE');
    try {
        absorbExternal(db);
        const v = newVersion(db, 'normal', label);
        db.run('UPDATE _h_state SET version = ?', [v]);
        fn();
        db.run('UPDATE _h_state SET version = NULL');
        if (db.get('SELECT 1 AS x FROM _h_log WHERE version = ?', [v])) setHead(db, v);
        else db.run('DELETE FROM _h_versions WHERE id = ?', [v]);
        db.exec('COMMIT');
    }
    catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

function chain(db, v) {
    const out = [];
    while (v !== 0) {
        out.push(v);
        v = db.get('SELECT parent FROM _h_versions WHERE id = ?', [v]).parent;
    }
    return out;
}

// ---- 적용

const tableInfo = (db, tbl) => {
    const r = db.get('SELECT pk, cols FROM _h_tables WHERE tbl = ?', [tbl]);
    return { pk: JSON.parse(r.pk), cols: JSON.parse(r.cols) };
};

/** 기록 l 의 열 c 값을 꺼내는 SQL 식. side 0 은 이전 값, 1 은 새 값이다. 값은 JS 를 거치지 않는다. */
function val(c, side) {
    const path = str(`$."${c}"[${side}]`);
    return `CASE WHEN json_type(l.changes, ${path}) = 'object'
        THEN (SELECT b.value FROM _h_blobs b WHERE b.log = l.id AND b.col = ${str(c)} AND b.side = ${side})
        ELSE json_extract(l.changes, ${path}) END`;
}

/** 기록이 가리키는 행을 찾는 조건. 기록의 pk 는 바뀌기 전 키다. update 를 거꾸로 적용할 때는 바뀐 뒤 키로 찾는다. */
function rowWhere(t, pk, log, cols, forward) {
    const keyVal = (i) => `CASE WHEN json_type(l.pk, '$[${i}]') = 'object' THEN unhex(json_extract(l.pk, '$[${i}]."$b"')) ELSE json_extract(l.pk, '$[${i}]') END`;
    return pk.map((c, i) => `${t}.${id(c)} = ${!forward && log.op === 'u' && cols.includes(c) ? val(c, 1) : keyVal(i)}`).join(' AND ');
}

const one = (db, log) => { const n = changed(db); if (n !== 1) throw new Error(`기록 ${log.id} 적용 실패: ${n} 행`); };

/** 기록 하나를 정방향 또는 역방향으로 테이블에 적용한다. */
function apply(db, log, forward) {
    const { pk } = tableInfo(db, log.tbl);
    const cols = Object.keys(JSON.parse(log.changes));
    const op = forward ? log.op : { i: 'd', d: 'i', u: 'u' }[log.op];
    const side = forward ? 1 : 0;
    const t = id(log.tbl);
    if (op === 'i') {
        db.run(`INSERT INTO ${t} (${cols.map(id).join(', ')}) SELECT ${cols.map((c) => val(c, side)).join(', ')} FROM _h_log l WHERE l.id = ?`, [log.id]);
    }
    else {
        const where = rowWhere(t, pk, log, cols, forward);
        if (op === 'd') db.run(`DELETE FROM ${t} WHERE EXISTS (SELECT 1 FROM _h_log l WHERE l.id = ? AND ${where})`, [log.id]);
        else db.run(`UPDATE ${t} SET ${cols.map((c) => `${id(c)} = ${val(c, side)}`).join(', ')} FROM _h_log l WHERE l.id = ? AND ${where}`, [log.id]);
    }
    one(db, log);
}

/**
 * 합친 버전을 적용한다. 합친 버전의 기록은 행마다 처음과 끝만 남아서, 순서대로 적용하면
 * 중간에 UNIQUE 나 기본 키가 겹칠 수 있다. 그래서 세 단계로 나눈다.
 * 1) 지울 행을 지운다. 2) 고칠 행을 임시 테이블로 빼내서 고친 뒤 다시 넣는다. 3) 넣을 행을 넣는다.
 * 2)와 3)의 중간 상태는 항상 최종 상태의 부분집합이므로 제약을 어기지 않는다.
 */
function applyMerged(db, v, forward) {
    const logs = db.all('SELECT * FROM _h_log WHERE version = ? ORDER BY id', [v]);
    const opOf = (l) => (forward ? l.op : { i: 'd', d: 'i', u: 'u' }[l.op]);
    for (const l of logs) if (opOf(l) === 'd') apply(db, l, forward);

    const updates = logs.filter((l) => l.op === 'u');
    const holds = new Map();
    for (const l of updates) {
        const { pk, cols } = tableInfo(db, l.tbl);
        const t = id(l.tbl);
        let hold = holds.get(l.tbl);
        if (!hold) {
            hold = `temp.${id(`_h_hold_${l.tbl}`)}`;
            db.exec(`DROP TABLE IF EXISTS ${hold}; CREATE TABLE ${hold} AS SELECT 0 AS _h_l, ${cols.map(id).join(', ')} FROM ${t} WHERE 0`);
            holds.set(l.tbl, hold);
        }
        const where = rowWhere(t, pk, l, Object.keys(JSON.parse(l.changes)), forward);
        db.run(`INSERT INTO ${hold} SELECT l.id, ${cols.map((c) => `${t}.${id(c)}`).join(', ')} FROM ${t}, _h_log l WHERE l.id = ? AND ${where}`, [l.id]);
        one(db, l);
        db.run(`DELETE FROM ${t} WHERE EXISTS (SELECT 1 FROM _h_log l WHERE l.id = ? AND ${where})`, [l.id]);
        one(db, l);
    }
    for (const l of updates) {
        const cols = Object.keys(JSON.parse(l.changes));
        db.run(`UPDATE ${holds.get(l.tbl)} SET ${cols.map((c) => `${id(c)} = ${val(c, forward ? 1 : 0)}`).join(', ')} FROM _h_log l WHERE l.id = ? AND _h_l = l.id`, [l.id]);
        one(db, l);
    }
    for (const [tbl, hold] of holds) {
        const list = tableInfo(db, tbl).cols.map(id).join(', ');
        db.run(`INSERT INTO ${id(tbl)} (${list}) SELECT ${list} FROM ${hold}`);
        db.exec(`DROP TABLE ${hold}`);
    }

    for (const l of logs) if (opOf(l) === 'i') apply(db, l, forward);
}

function applyVersion(db, v, forward) {
    if (db.get('SELECT merged FROM _h_versions WHERE id = ?', [v]).merged) return applyMerged(db, v, forward);
    const logs = db.all(`SELECT * FROM _h_log WHERE version = ? ORDER BY id ${forward ? '' : 'DESC'}`, [v]);
    for (const l of logs) apply(db, l, forward);
}

/** head 에서 공통 조상까지 되돌린 뒤 target 까지 다시 적용한다. */
export function goto(db, target) {
    const fk = db.get('PRAGMA foreign_keys').foreign_keys;
    // 연쇄 삭제도 기록에 들어 있으므로, 적용하는 동안 외래 키 동작을 끈다. 트랜잭션 안에서는 바꿀 수 없다.
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    try {
        absorbExternal(db);
        const from = chain(db, headOf(db));
        const to = chain(db, target);
        const toSet = new Set(to), fromSet = new Set(from);
        const up = [];
        for (const v of from) { if (toSet.has(v)) break; up.push(v); }
        const down = [];
        for (const v of to) { if (fromSet.has(v)) break; down.push(v); }
        // 기록하는 테이블에 걸린 사용자 트리거는 이동하는 동안 떼어 둔다. 그 효과는 이미 기록에 들어 있다.
        // 실패하면 ROLLBACK 이 트리거도 되돌린다.
        const userTriggers = db.all(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
            AND tbl_name IN (SELECT tbl FROM _h_tables) AND substr(name, 1, 3) <> '_h_'
            AND name NOT IN (SELECT name FROM _h_replay_triggers)`);
        for (const t of userTriggers) db.exec(`DROP TRIGGER ${id(t.name)}`);
        db.run('UPDATE _h_state SET recording = 0');
        for (const v of up) applyVersion(db, v, false);
        for (const v of down.reverse()) applyVersion(db, v, true);
        db.run('UPDATE _h_state SET recording = 1');
        for (const t of userTriggers) db.exec(t.sql);
        setHead(db, target);
        db.exec('COMMIT');
    }
    catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
    finally {
        db.exec(`PRAGMA foreign_keys = ${fk}`);
    }
}

// ---- 압축: 연속된 버전을 통째로 합친다. 남는 버전은 항상 정확하다.

/**
 * level 이상인 등급을 바꾼 버전은 새 묶음을 시작한다(약한 압축 1, 강한 압축 2).
 * 부모가 head 이거나 자식이 둘 이상인 갈림길이면 합치지 않는다.
 */
export function compress(db, level) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const head = headOf(db);
        const versions = db.all(`SELECT v.id, v.parent, v.merged,
            (SELECT max(grade) FROM _h_log WHERE version = v.id) AS grade,
            (SELECT count(*) FROM _h_versions c WHERE c.parent = v.id) AS children
            FROM _h_versions v ORDER BY v.id`);
        const byId = new Map(versions.map((v) => [v.id, v]));
        // 합쳐질 버전마다, 원래 버전의 기록을 오래된 순서로 기억한다.
        const segment = (v) => ({ merged: v.merged === 1, ids: db.all('SELECT id FROM _h_log WHERE version = ? ORDER BY id', [v.id]).map((l) => l.id) });
        const touched = new Map();
        for (const v of versions) {
            const p = v.parent;
            if (p === 0 || p === head || byId.get(p).children !== 1 || (v.grade ?? 0) >= level) continue;
            const segments = [...(touched.get(p) ?? [segment(byId.get(p))]), segment(v)];
            db.run('UPDATE _h_log SET version = ? WHERE version = ?', [v.id, p]);
            db.run('UPDATE _h_versions SET parent = (SELECT parent FROM _h_versions WHERE id = ?), merged = 1 WHERE id = ?', [p, v.id]);
            db.run('DELETE FROM _h_versions WHERE id = ?', [p]);
            touched.delete(p);
            touched.set(v.id, segments);
        }
        for (const [v, segments] of touched) composeVersion(db, v, segments);
        db.exec('COMMIT');
    }
    catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

const BLOB_OLD = '{"$b":0}', BLOB_NEW = '{"$b":1}';

/**
 * 한 버전에 모인 기록을 행마다 하나로 합친다. 열마다 처음 이전 값과 마지막 새 값만 남긴다.
 * 기본 키가 바뀌어도 같은 행으로 따라간다.
 *
 * 합치지 않은 버전의 기록은 일어난 순서대로 하나씩 읽는다. 이미 합친 버전의 기록은 순서에 뜻이 없고
 * "동시에 일어난 변화"이므로 한 덩어리로 읽는다. 덩어리 안의 모든 기록은 덩어리 직전 상태에서 행을 찾는다.
 */
function composeVersion(db, v, segments) {
    const entries = [];
    const live = new Map(); // 지금 그 키로 있는 행
    const dead = new Map(); // 이 버전 안에서 지워진 행. 같은 키로 다시 넣으면 이어 붙인다.
    const at = (tbl, pk) => `${tbl}\n${pk}`;
    // 값은 JSON 텍스트 그대로 다룬다. JS 숫자로 바꾸면 1.0 과 1 의 구분이 사라진다.
    const fresh = (parts, log) => new Map(parts.map((p) => [p.k, { o: p.o, oLog: log, n: p.n, nLog: log }]));
    const create = (l, op, cols) => {
        const e = { first: l.id, tbl: l.tbl, pk: l.pk, now: l.pk, op, grade: 0, cols };
        entries.push(e);
        return e;
    };

    function absorb(block) {
        const items = block.map((l) => {
            const key = at(l.tbl, l.pk);
            const parts = db.all('SELECT j.key AS k, j.value -> 0 AS o, j.value -> 1 AS n FROM json_each(?) j', [l.changes]);
            return { l, key, parts, cur: l.op === 'i' ? dead.get(key) : live.get(key) };
        });
        for (const { l, key } of items) (l.op === 'i' ? dead : live).delete(key);
        for (const { l, key, parts, cur: found } of items) {
            let cur = found;
            if (l.op === 'i') {
                if (!cur) cur = create(l, 'i', fresh(parts, l.id));
                else if (cur.op === 'd') {
                    // 원래 있던 행을 지웠다가 같은 키로 다시 넣었다.
                    cur.op = 'u';
                    for (const p of parts) Object.assign(cur.cols.get(p.k), { n: p.n, nLog: l.id });
                }
                else {
                    cur.op = 'i';
                    cur.cols = fresh(parts, l.id);
                }
                cur.now = l.pk;
                live.set(key, cur);
            }
            else if (l.op === 'u') {
                cur ??= create(l, 'u', new Map());
                for (const p of parts) {
                    const c = cur.cols.get(p.k);
                    if (c) Object.assign(c, { n: p.n, nLog: l.id });
                    else cur.cols.set(p.k, { o: p.o, oLog: l.id, n: p.n, nLog: l.id });
                }
                const pkCols = tableInfo(db, l.tbl).pk;
                cur.now = l.pk;
                if (parts.some((p) => pkCols.includes(p.k))) {
                    const elems = db.all('SELECT (?1 -> j.key) AS t FROM json_each(?1) j ORDER BY j.key', [l.pk]).map((r) => r.t);
                    pkCols.forEach((c, i) => {
                        const p = parts.find((x) => x.k === c);
                        if (!p) return;
                        elems[i] = p.n !== BLOB_NEW ? p.n
                            : db.get(`SELECT json_object('$b', hex(value)) AS t FROM _h_blobs WHERE log = ? AND col = ? AND side = 1`, [l.id, c]).t;
                    });
                    cur.now = `[${elems.join(',')}]`;
                }
                live.set(at(l.tbl, cur.now), cur);
            }
            else {
                if (!cur) cur = create(l, 'd', fresh(parts, l.id));
                else if (cur.op === 'i') {
                    // 이 버전 안에서 넣었다가 지웠다. 기록이 남지 않는다.
                    cur.op = null;
                    cur.cols = new Map();
                }
                else {
                    const before = cur.cols;
                    cur.op = 'd';
                    cur.cols = new Map(parts.map((p) => {
                        const c = before.get(p.k);
                        return [p.k, { o: c ? c.o : p.o, oLog: c ? c.oLog : l.id, n: 'null', nLog: null }];
                    }));
                }
                dead.set(key, cur);
            }
            cur.grade = Math.max(cur.grade, l.grade);
        }
    }

    const ids = [];
    for (const seg of segments) {
        if (seg.ids.length === 0) continue;
        ids.push(...seg.ids);
        const logs = db.all(`SELECT * FROM _h_log WHERE id IN (${seg.ids.join(',')}) ORDER BY id`);
        for (const block of seg.merged ? [logs] : logs.map((l) => [l])) absorb(block);
    }

    const same = (k, c) => {
        if (c.o === BLOB_OLD && c.n === BLOB_NEW) {
            return db.get(`SELECT a.value IS b.value AS s FROM _h_blobs a, _h_blobs b
                WHERE a.log = ? AND a.col = ? AND a.side = 0 AND b.log = ? AND b.col = ? AND b.side = 1`, [c.oLog, k, c.nLog, k]).s === 1;
        }
        return c.o === c.n;
    };
    db.run('DELETE FROM _h_log WHERE version = ?', [v]);
    for (const r of entries.sort((a, b) => a.first - b.first)) {
        if (r.op === null) continue;
        const cols = [...r.cols].filter(([k, c]) => r.op !== 'u' || !same(k, c));
        if (cols.length === 0) continue;
        const changes = `{${cols.map(([k, c]) => `${JSON.stringify(k)}:[${c.o},${c.n}]`).join(',')}}`;
        // 넣은 행의 pk 는 마지막 키다. 수정과 삭제의 pk 는 이 버전에 들어오기 전 키다.
        const pk = r.op === 'i' ? r.now : r.pk;
        const log = Number(db.run('INSERT INTO _h_log (version, tbl, op, pk, grade, changes) VALUES (?, ?, ?, ?, ?, json(?))', [v, r.tbl, r.op, pk, r.grade, changes]).lastInsertRowid);
        for (const [k, c] of cols) {
            if (c.o === BLOB_OLD) db.run('UPDATE _h_blobs SET log = ? WHERE log = ? AND col = ? AND side = 0', [log, c.oLog, k]);
            if (c.n === BLOB_NEW) db.run('UPDATE _h_blobs SET log = ? WHERE log = ? AND col = ? AND side = 1', [log, c.nLog, k]);
        }
    }
    if (ids.length) db.run(`DELETE FROM _h_blobs WHERE log IN (${ids.join(',')})`);
}
