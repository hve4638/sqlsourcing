// 강제 종료 시험의 시나리오. 테스트가 불러다 쓰고, 자식 프로세스로도 실행한다.
// 자식은 행동을 하다가 N 번째 SQL 문장 직전에 스스로 SIGKILL 로 죽는다.

import { openHistory, type History, type Migration } from './index';
import { testDrivers } from './test-helpers';

export const migrations: Migration[] = [
    (m) => {
        m.exec(`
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
        m.track('docs', { title: 'weak' });
        m.track('stats', { edits: 'weak' });
        m.track('files', { data: 'weak' });
        for (const name of ['fts_i', 'fts_d', 'fts_u']) m.replayTrigger(name);
    },
];

export const actions = {
    goto: (db: History, target: number) => db.goto(target),
    write: (db: History) => db.transaction(() => {
        db.run(`UPDATE docs SET title = '죽기 전 수정' WHERE id = 2`);
        db.run(`INSERT INTO files VALUES (9, x'c0ffee')`);
        db.run(`DELETE FROM docs WHERE id = 3`);
    }),
    compress: (db: History) => { db.compress('weak'); },
};
export type Action = keyof typeof actions;

export const MARK = '--crash-child';

if (process.argv[2] === MARK) {
    const [, , , driver, path, action, target, n] = process.argv;
    const d = (await testDrivers()).find((t) => t.name === driver)!.open(path);
    d.exec('PRAGMA foreign_keys = ON');
    const db = openHistory(d, { migrations });
    // 여는 동안의 문장은 세지 않는다. 행동이 실행하는 문장만 센다.
    let count = 0;
    for (const name of ['exec', 'run', 'get', 'all'] as const) {
        const real = d[name] as (...args: unknown[]) => unknown;
        (d as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
            if (++count === Number(n)) {
                process.kill(process.pid, 'SIGKILL');
                for (;;); // 신호가 닿기 전에 다음 문장을 실행하지 않게 한다
            }
            return real(...args);
        };
    }
    actions[action as Action](db, Number(target));
    process.stdout.write(String(count));
    process.exit(0);
}
