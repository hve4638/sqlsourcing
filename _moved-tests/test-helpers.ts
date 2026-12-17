// 테스트에서만 쓴다. 번들에 들어가지 않는다.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunSqlite, betterSqlite3, nodeSqlite } from './drivers';
import type { Driver, History } from './types';

declare const Bun: unknown;
export const isBun = typeof Bun !== 'undefined';

export interface TestDriver {
    name: string;
    open(path?: string): Driver;
    /** 정수를 bigint 로 돌려주게 설정한 연결. */
    openBigInt(path?: string): Driver;
}

// 이름을 변수로 넘겨서 번들러와 타입 검사가 이 런타임에 없는 모듈을 찾지 않게 한다.
const load = (name: string): Promise<any> => import(name);

/** 지금 런타임에서 쓸 수 있는 드라이버. bun 에서는 bun:sqlite, node 에서는 node:sqlite 와 better-sqlite3 다. */
export async function testDrivers(): Promise<TestDriver[]> {
    if (isBun) {
        const { Database } = await load('bun:sqlite');
        return [{
            name: 'bun:sqlite',
            open: (path = ':memory:') => bunSqlite(new Database(path)),
            openBigInt: (path = ':memory:') => bunSqlite(new Database(path, { safeIntegers: true })),
        }];
    }
    const { DatabaseSync } = await load('node:sqlite');
    const Better = (await load('better-sqlite3')).default;
    return [
        {
            name: 'node:sqlite',
            open: (path = ':memory:') => nodeSqlite(new DatabaseSync(path)),
            openBigInt: (path = ':memory:') => nodeSqlite(new DatabaseSync(path, { readBigInts: true })),
        },
        {
            name: 'better-sqlite3',
            open: (path = ':memory:') => betterSqlite3(new Better(path)),
            openBigInt: (path = ':memory:') => betterSqlite3(new Better(path).defaultSafeIntegers(true)),
        },
    ];
}

/** 임시 폴더를 만든다. 돌려준 함수로 지운다. */
export function tempDir(): { dir: string; file(name: string): string; remove(): void } {
    const dir = mkdtempSync(join(tmpdir(), 'undo-tree-'));
    return { dir, file: (name) => join(dir, name), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 지금 있는 모든 버전의 내용을 저장한다. 현재 위치는 그대로 돌려놓는다. */
export function record(db: History, dump: () => string, from = 0): Map<number, string> {
    const head = db.head, want = new Map<number, string>();
    for (const v of db.versions()) {
        if (v.id < from) continue;
        db.goto(v.id);
        want.set(v.id, dump());
    }
    db.goto(head);
    return want;
}

/** 남은 버전의 모든 쌍 사이를 이동해서 저장해 둔 내용과 비교한다. 틀린 곳의 목록을 돌려준다. */
export function mismatches(db: History, dump: () => string, want: Map<number, string>, from = 0): string[] {
    const head = db.head, ids = db.versions().map((v) => v.id).filter((id) => id >= from);
    const bad: string[] = [];
    for (const a of ids) for (const b of ids) {
        try {
            db.goto(a);
            db.goto(b);
            if (dump() !== want.get(b)) bad.push(`${a} -> ${b}: ${dump()} / 기대 ${want.get(b)}`);
        }
        catch (err) {
            bad.push(`${a} -> ${b}: ${(err as Error).message}`);
        }
    }
    db.goto(head);
    return bad;
}

export const tree = (db: History): string => db.versions().map((v) => `${v.id}<-${v.parent}`).join(' ');
