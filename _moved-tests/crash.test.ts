// 이동, 쓰기, 압축 도중에 프로세스가 죽어도 DB 가 "하기 전" 또는 "한 뒤" 상태인지 확인한다.
// 기본은 문장 4개마다 한 곳과 끝의 몇 곳에서 죽인다. CRASH_STEP=1 이면 모든 문장 앞에서 죽이고 WAL 도 본다.

import { spawnSync } from 'node:child_process';
import { copyFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { openHistory, type History } from './index';
import { actions, MARK, migrations, type Action } from './crash-child';
import { isBun, tempDir, testDrivers } from './test-helpers';

const STEP = Number(process.env['CRASH_STEP'] ?? 4);
const child = fileURLToPath(new URL('./crash-child.ts', import.meta.url));

/** 사용자 테이블, 트리거 정의, 기록 테이블을 모두 담는다. 시각(at)은 실행마다 달라서 뺀다. */
function dump(db: History): string {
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

describe.each(await testDrivers())('$name', ({ name, open }) => {
    const tmp = tempDir();
    afterAll(() => tmp.remove());
    const clean = (path: string) => { for (const ext of ['', '-journal', '-wal', '-shm']) rmSync(path + ext, { force: true }); };
    const reopen = (path: string): History => {
        const d = open(path);
        d.exec('PRAGMA foreign_keys = ON');
        return openHistory(d, { migrations });
    };

    /** 합친 버전과 가지가 있는 DB 를 만든다. 옛 가지의 끝 버전을 돌려준다. */
    function build(path: string, wal: boolean): number {
        clean(path);
        const d = open(path);
        if (wal) d.exec('PRAGMA journal_mode = WAL');
        d.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = OFF');
        const db = openHistory(d, { migrations });
        const w = (...sqls: string[]) => db.transaction(() => { for (const s of sqls) db.run(s); });
        w(`INSERT INTO docs VALUES (1, '가', 'x'), (2, '나', 'x'), (3, '다', 'x')`);
        w(`UPDATE docs SET owner = 'y' WHERE id = 1`);
        w(`UPDATE docs SET title = '임시' WHERE id = 1`, `UPDATE docs SET title = '가' WHERE id = 2`, `UPDATE docs SET title = '나' WHERE id = 1`); // 제목 맞바꾸기
        w(`INSERT INTO files VALUES (1, x'00ff')`);
        w(`UPDATE files SET data = x'aabbcc' WHERE id = 1`);
        db.compress('weak'); // 합친 버전을 만든다
        const oldTip = db.head;
        db.goto(db.versions()[1]!.id);
        w(`UPDATE docs SET title = '갈래 1' WHERE id = 3`); // 새 가지
        w(`UPDATE docs SET title = '갈래 2' WHERE id = 3`);
        w(`UPDATE files SET data = x'01' WHERE id = 1`, `DELETE FROM files WHERE id = 1`);
        db.close();
        if (wal) {
            // WAL 에서는 내용이 -wal 파일에 있을 수 있다. 본 파일만 복사하므로 먼저 본 파일로 옮긴다.
            const c = open(path);
            c.exec('PRAGMA wal_checkpoint(TRUNCATE)');
            c.close();
        }
        return oldTip;
    }

    function scenario(wal: boolean, action: Action): void {
        const base = tmp.file('base.db'), work = tmp.file('work.db');
        const target = build(base, wal);
        const spawn = (n: number) => {
            clean(work);
            copyFileSync(base, work);
            return spawnSync(process.execPath, [...(isBun ? [] : ['--import', 'tsx', '--no-warnings']), child, MARK, name, work, action, String(target), String(n)], { encoding: 'utf8' });
        };

        let db = reopen(base);
        const before = dump(db);
        db.close();
        // 죽지 않고 끝까지 한 결과와 문장 수
        const done = spawn(0);
        expect(done.status, done.stderr).toBe(0);
        const total = Number(done.stdout);
        db = reopen(work);
        const after = dump(db);
        db.close();
        expect(after).not.toBe(before);

        const points = new Set<number>();
        for (let n = 1; n <= total; n += STEP) points.add(n);
        for (let n = Math.max(1, total - 3); n <= total; n++) points.add(n);
        let sawBefore = 0;
        for (const n of points) {
            const r = spawn(n);
            expect(r.signal, `n=${n} ${r.stderr}`).toBe('SIGKILL');
            db = reopen(work);
            try {
                const state = dump(db);
                expect(db.get<{ integrity_check: string }>('PRAGMA integrity_check')!.integrity_check).toBe('ok');
                expect([before, after], `n=${n}: 하기 전도 한 뒤도 아닌 상태`).toContain(state);
                if (state === before) sawBefore++;
                // 다시 연 뒤에도 평소처럼 쓸 수 있어야 한다.
                db.goto(target);
                db.goto(db.versions()[1]!.id);
            }
            finally {
                db.close();
            }
        }
        // COMMIT 앞에서 죽인 경우는 모두 하기 전 상태다.
        expect(sawBefore).toBeGreaterThan(0);
    }

    const modes = STEP === 1 ? [false, true] : [false];
    for (const wal of modes) {
        for (const action of ['goto', 'write', 'compress'] as const) {
            test(`${wal ? 'WAL' : '저널'}: ${action} 도중에 죽어도 하기 전 또는 한 뒤 상태다`, () => scenario(wal, action), 300_000);
        }
    }
});
