// 여러 버전의 기록을 행마다 하나로 합치는 계산. DB 를 직접 쓰지 않는다.

export type Op = 'i' | 'u' | 'd';

/** 기록의 열 하나. 값은 JSON 텍스트다. */
export interface Part {
    col: string;
    before: string;
    after: string;
}

export interface SourceLog {
    id: number;
    tbl: string;
    op: Op;
    pk: string;
    grade: number;
    parts: Part[];
}

/** 원래 버전 하나의 기록. */
export interface Segment {
    /** 이미 합친 버전인지. */
    merged: boolean;
    logs: SourceLog[];
}

/** 합친 뒤의 열 하나. beforeLog 와 afterLog 는 그 값이 나온 기록이고, BLOB 을 찾을 때 쓴다. */
export interface Cell {
    before: string;
    beforeLog: number;
    after: string;
    afterLog: number | null;
}

export interface ComposedLog {
    tbl: string;
    op: Op;
    pk: string;
    grade: number;
    /** [열 이름, 값] 의 목록. */
    cells: [string, Cell][];
}

/** 계산에 필요한 DB 조회. */
export interface ComposeHost {
    pkCols(tbl: string): string[];
    /** pk(JSON 배열 텍스트)를 원소별 JSON 텍스트로 나눈다. */
    pkElems(pk: string): string[];
    /** 기록 log 의 열 col 새 값(BLOB)을 pk 에 적는 형태의 JSON 텍스트로. */
    blobKey(log: number, col: string): string;
    /** beforeLog 의 이전 값과 afterLog 의 새 값이 같은 BLOB 인지. */
    sameBlob(col: string, beforeLog: number, afterLog: number): boolean;
}

/** changes 안에서 BLOB 자리를 나타내는 표시. 값은 _h_blobs 에 있다. */
export const BLOB_OLD = '{"$b":0}', BLOB_NEW = '{"$b":1}';

/** 묶음 안에서 행 하나가 거친 변화. */
interface Entry {
    /** 이 행을 처음 바꾼 기록. 결과를 이 순서로 놓는다. */
    firstLog: number;
    tbl: string;
    /** 이 묶음에 들어오기 전의 키. */
    startKey: string;
    /** 지금 키. */
    currentKey: string;
    /** null 은 이 묶음 안에서 넣었다가 지워서 남길 것이 없다는 뜻이다. */
    op: Op | null;
    grade: number;
    cells: Map<string, Cell>;
}

/**
 * 오래된 순서로 놓인 버전들의 기록을 행마다 하나로 합친다. 열마다 처음 이전 값과 마지막 새 값만 남긴다.
 * 기본 키가 바뀌어도 같은 행으로 따라간다.
 *
 * 결과의 pk 는 수정과 삭제에서는 묶음에 들어오기 전 키이고, 추가에서는 마지막 키다.
 * 결과의 순서에는 뜻이 없다. 모두 동시에 일어난 변화로 읽어야 한다.
 */
export function compose(segments: Segment[], host: ComposeHost): ComposedLog[] {
    const entries: Entry[] = [];
    const live = new Map<string, Entry>(); // 지금 그 키로 있는 행
    const dead = new Map<string, Entry>(); // 이 묶음 안에서 지워진 행. 같은 키로 다시 넣으면 이어 붙인다.
    const at = (tbl: string, pk: string) => `${tbl}\n${pk}`;
    // WHY: 값을 JSON 텍스트 그대로 다룬다. JS 숫자로 바꾸면 1.0 과 1 의 구분이 사라진다.
    const fresh = (l: SourceLog) => new Map(l.parts.map((p): [string, Cell] => [p.col, { before: p.before, beforeLog: l.id, after: p.after, afterLog: l.id }]));
    const create = (l: SourceLog, op: Op, cells: Map<string, Cell>): Entry => {
        const e: Entry = { firstLog: l.id, tbl: l.tbl, startKey: l.pk, currentKey: l.pk, op, grade: 0, cells };
        entries.push(e);
        return e;
    };

    const keyAfter = (l: SourceLog): string => {
        const pkCols = host.pkCols(l.tbl);
        if (!l.parts.some((p) => pkCols.includes(p.col))) return l.pk;
        const elems = host.pkElems(l.pk);
        pkCols.forEach((c, i) => {
            const p = l.parts.find((x) => x.col === c);
            if (p) elems[i] = p.after === BLOB_NEW ? host.blobKey(l.id, c) : p.after;
        });
        return `[${elems.join(',')}]`;
    };

    // WHY: 덩어리 안의 기록은 모두 덩어리 직전 상태에서 행을 찾는다. 합친 버전의 기록은 일어난 순서가 아니어서,
    //      앞 기록의 키 이동을 먼저 반영하면 뒤 기록이 다른 행을 자기 행으로 잘못 잇는다.
    const absorb = (block: SourceLog[]): void => {
        const found = block.map((l) => (l.op === 'i' ? dead : live).get(at(l.tbl, l.pk)));
        for (const l of block) (l.op === 'i' ? dead : live).delete(at(l.tbl, l.pk));
        block.forEach((l, i) => {
            const key = at(l.tbl, l.pk);
            let cur = found[i];
            if (l.op === 'i') {
                if (!cur) cur = create(l, 'i', fresh(l));
                else if (cur.op === 'd') {
                    // 원래 있던 행을 지웠다가 같은 키로 다시 넣었다.
                    cur.op = 'u';
                    for (const p of l.parts) Object.assign(cur.cells.get(p.col)!, { after: p.after, afterLog: l.id });
                }
                else {
                    cur.op = 'i';
                    cur.cells = fresh(l);
                }
                cur.currentKey = l.pk;
                live.set(key, cur);
            }
            else if (l.op === 'u') {
                cur ??= create(l, 'u', new Map());
                for (const p of l.parts) {
                    const c = cur.cells.get(p.col);
                    if (c) Object.assign(c, { after: p.after, afterLog: l.id });
                    else cur.cells.set(p.col, { before: p.before, beforeLog: l.id, after: p.after, afterLog: l.id });
                }
                cur.currentKey = keyAfter(l);
                live.set(at(l.tbl, cur.currentKey), cur);
            }
            else {
                if (!cur) cur = create(l, 'd', fresh(l));
                else if (cur.op === 'i') {
                    cur.op = null;
                    cur.cells = new Map();
                }
                else {
                    const earlier = cur.cells;
                    cur.op = 'd';
                    cur.cells = new Map(l.parts.map((p): [string, Cell] => {
                        const c = earlier.get(p.col);
                        return [p.col, { before: c ? c.before : p.before, beforeLog: c ? c.beforeLog : l.id, after: 'null', afterLog: null }];
                    }));
                }
                dead.set(key, cur);
            }
            cur.grade = Math.max(cur.grade, l.grade);
        });
    };

    for (const seg of segments) {
        if (seg.merged) absorb(seg.logs);
        else for (const l of seg.logs) absorb([l]);
    }

    const same = (col: string, c: Cell): boolean =>
        c.before === BLOB_OLD && c.after === BLOB_NEW ? host.sameBlob(col, c.beforeLog, c.afterLog!) : c.before === c.after;
    const out: ComposedLog[] = [];
    for (const e of entries.sort((a, b) => a.firstLog - b.firstLog)) {
        if (e.op === null) continue;
        // 결과가 처음과 같아진 열은 뺀다.
        const cells = [...e.cells].filter(([col, c]) => e.op !== 'u' || !same(col, c));
        if (cells.length === 0) continue;
        out.push({ tbl: e.tbl, op: e.op, pk: e.op === 'i' ? e.currentKey : e.startKey, grade: e.grade, cells });
    }
    return out;
}
