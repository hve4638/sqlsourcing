// 무작위 쓰기와 압축으로 "남은 버전은 항상 정확하다"를 확인한다.
// 횟수는 FUZZ_ROUNDS 로 늘린다. 실패하면 메시지에 seed 가 나온다.

import { describe, expect, test } from 'vitest';
import { openHistory, type Migration } from './index';
import { testDrivers } from './test-helpers';

const ROUNDS = Number(process.env['FUZZ_ROUNDS'] ?? 12);

function rng(seed: number): () => number {
    return () => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const migrations: Migration[] = [
    (m) => {
        m.exec(`
            CREATE TABLE items (id INTEGER PRIMARY KEY, slot INTEGER UNIQUE, body TEXT, data BLOB, score REAL, owner TEXT, status TEXT);
            CREATE TABLE notes (item INTEGER REFERENCES items (id) ON DELETE CASCADE ON UPDATE CASCADE, n INTEGER, text TEXT, PRIMARY KEY (item, n));
            CREATE TABLE tags (id PRIMARY KEY, label TEXT) WITHOUT ROWID;
        `);
        m.track('items', { id: 'weak', slot: 'weak', body: 'weak', data: 'weak', score: 'weak', status: 'keep' });
        m.track('notes', { item: 'weak', n: 'weak', text: 'weak' });
        m.track('tags', { id: 'weak', label: 'weak' });
    },
];

describe.each(await testDrivers())('$name', ({ open }) => {
    function round(seed: number): { versions: number; absorbed: number; checks: number } {
        const rand = rng(seed);
        const int = (n: number) => Math.floor(rand() * n);
        const pick = <T>(list: T[]): T => list[int(list.length)]!;
        const d = open();
        d.exec('PRAGMA foreign_keys = ON');
        const db = openHistory(d, { migrations });
        const base = db.head;

        const k = () => 1 + int(6);
        // 0.1 + 0.2 와 1e300 / 3 은 글로 적으면 값이 달라지는 실수다.
        const value = () => pick([`'글${int(4)}'`, `x'${int(256).toString(16).padStart(2, '0')}'`, 'NULL', `${int(3)}.0`, `${int(3)}`, `(0.1 + 0.${int(3)})`, `(1e300 / 3)`]);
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
            () => `UPDATE items SET score = ${int(7)} / 3.0 WHERE id = ${k()}`,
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
            db.all(`SELECT id, slot, body, typeof(data) AS dt, hex(data) AS dh, CASE WHEN typeof(data) = 'real' THEN data END AS dr, typeof(score) AS st, score, owner, status FROM items ORDER BY id`),
            db.all('SELECT * FROM notes ORDER BY item, n'),
            db.all('SELECT typeof(id) AS t, hex(id) AS h, label FROM tags ORDER BY 1, 2'),
        ]);
        const ids = () => db.versions().map((v) => v.id);
        const want = new Map<number, string>([[base, dump()]]);
        const stats = { versions: 0, absorbed: 0, checks: 0 };

        const step = () => {
            // 가끔 옛 버전으로 가서 가지를 만든다.
            if (rand() < 0.08) db.goto(pick(ids()));
            const head = db.head;
            try {
                // 문장 1~3개를 버전 하나로 쓴다. 제약에 걸리면 통째로 되돌아간다.
                db.transaction(() => { for (let i = 1 + int(3); i > 0; i--) db.run(pick(ops)()); });
            }
            catch { return; }
            if (db.head !== head) {
                want.set(db.head, dump());
                stats.versions++;
            }
        };
        const verify = (label: string) => {
            const all = ids(), head = db.head;
            for (const a of all) {
                // 모든 버전을 현재 위치에서, 그리고 무작위 버전 하나에서 간다.
                for (const from of [head, pick(all)]) {
                    db.goto(from);
                    db.goto(a);
                    stats.checks++;
                    if (dump() !== want.get(a)) throw new Error(`seed ${seed} ${label}: ${from} -> ${a} 불일치\n  실제 ${dump()}\n  기대 ${want.get(a)}`);
                }
            }
            db.goto(head);
            const orphans = db.get<{ n: number }>('SELECT count(*) AS n FROM _h_blobs WHERE log NOT IN (SELECT id FROM _h_log)')!.n;
            if (orphans) throw new Error(`seed ${seed} ${label}: 주인 없는 BLOB ${orphans}개`);
        };
        const squeeze = (level: 'weak' | 'strong', label: string) => {
            stats.absorbed += db.compress(level);
            // 같은 압축을 바로 다시 하면 더 합칠 것이 없다.
            expect(db.compress(level)).toBe(0);
            verify(label);
        };

        try {
            for (let i = 0; i < 40; i++) step();
            verify('압축 전');
            squeeze('weak', '약한 압축');
            for (let i = 0; i < 20; i++) step(); // 압축한 기록 위에 더 쓴다
            squeeze('weak', '약한 압축 2');
            squeeze('strong', '강한 압축');
        }
        catch (err) {
            throw err instanceof Error && err.message.startsWith('seed') ? err : new Error(`seed ${seed}: ${(err as Error).message}`);
        }
        finally {
            db.close();
        }
        return stats;
    }

    test(`무작위 ${ROUNDS}회`, () => {
        const total = { versions: 0, absorbed: 0, checks: 0 };
        for (let seed = 1; seed <= ROUNDS; seed++) {
            const s = round(seed);
            total.versions += s.versions;
            total.absorbed += s.absorbed;
            total.checks += s.checks;
        }
        // 압축이 실제로 버전을 합쳤어야 뜻이 있는 시험이다.
        expect(total.absorbed).toBeGreaterThan(ROUNDS * 5);
        console.log(`무작위 ${ROUNDS}회: 버전 ${total.versions}개 중 ${total.absorbed}개를 합침, 이동 뒤 비교 ${total.checks}번`);
    }, 20_000 * Math.max(ROUNDS, 6));
});
