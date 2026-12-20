import type { Change, CompressLevel, CompressOptions, Driver, History, Namespace, RevertOptions, Row, RunResult, SavePoint, Version, VersionsOptions, WriteOptions } from './types';
import { HistoryError } from './types';
import { APP_TEXT, appRead, appReads, appText, atomic, encodingOf, INT, keepRowid, readText, snapshot, stored, sync, type Reads } from './sql';
import { scopeKey } from './scope';
import { absorbExternal, checkScope, headOf, nextVersion, parentOf, pendingBoundary, seal, unversioned } from './versions';
import { goto, redo, revert, undo, view } from './move';
import { compress } from './compress';
import { changesOf, checkBase } from './changes';

/** 앱이 넘긴 수가 `min` 이상의 정수인지 본다. `what` 은 오류 메시지에 넣을 이름이다. */
function whole(n: number, what: string, min = 0): number {
    if (!Number.isInteger(n) || n < min) throw new HistoryError(`${what} 은 ${min} 이상의 정수여야 한다. 받은 값: ${String(n)}`);
    return n;
}

// 한 연결에서 열린 트랜잭션은 그 연결의 모든 핸들에 적용된다.
interface Session {
    writing?: { key: string; label: string | null };
    viewing?: boolean;
}

export class HistoryDb implements History {
    /** 마지막 `run` 이나 가장 바깥 `transaction` 이 만든 버전. */
    private made: number | null = null;
    /** 앱의 조회 문장을 실행할 곳. */
    private readonly reads: Reads;

    constructor(private readonly d: Driver, private readonly key = '', private readonly session: Session = {}) {
        this.reads = appReads(d);
    }

    scope(name: Namespace): History {
        const key = scopeKey(this.d, name);
        return key === this.key ? this : new HistoryDb(this.d, key, this.session);
    }

    private get writing(): boolean {
        return this.session.writing?.key === this.key;
    }

    get lastWrite(): number | null {
        return this.made;
    }

    get head(): number {
        // 이 transaction 이 이미 기록을 남겼으면 커밋할 때 현재 위치가 될 버전을 돌려준다.
        if (this.writing && unversioned(this.d, this.key)) return nextVersion(this.d);
        return headOf(this.d, this.key);
    }

    run(sql: string, params?: readonly unknown[], options?: WriteOptions): RunResult {
        return this.transaction(() => this.d.run(sql, params), options);
    }

    get<T = Row>(sql: string, params?: readonly unknown[]): T | undefined {
        return this.reads.get(sql, params) as T | undefined;
    }

    all<T = Row>(sql: string, params?: readonly unknown[]): T[] {
        return this.reads.all(sql, params) as T[];
    }

    // WHY: 함수를 실행하는 동안 라이브러리는 쓰는 문장을 하나도 실행하지 않는다. 기록 트리거는 버전 번호 없이 기록하고,
    //      함수가 끝난 뒤에 버전 행을 만들어서 그 기록에 번호를 적는다. 이유는 두 가지다.
    //      읽기만 하는 `transaction` 이 아무것도 쓰지 않는다. 버전 행을 미리 넣었다가 지우면 그 변경이 커밋되어서 파일에 쓰고,
    //      다른 연결의 `PRAGMA data_version` 이 바뀐다. `head` 와 내용을 함께 읽으려고 여는 `transaction` 이 그런 경우다.
    //      그리고 앱의 문장 사이에 라이브러리의 문장이 끼지 않아서, 앱의 SQL 이 읽는 `changes()` 가 직전의 앱 문장을 가리킨다.
    transaction<T>(fn: () => T, options?: WriteOptions): T {
        if (this.session.writing) {
            if (!this.writing) throw new HistoryError('transaction 안에서 다른 네임스페이스로 쓸 수 없다.');
            // WHY: 안쪽 쓰기는 바깥 것에 포함될 뿐이어서 따로 되돌릴 수 없다. 안쪽의 base 를 조용히 무시하면 막았다고 믿은 쓰기가 그대로 남는다.
            if (options?.base !== undefined) throw new HistoryError('base 는 가장 바깥의 transaction 이나 run 에만 줄 수 있다.');
            // 안쪽 transaction 의 함수에도 같은 검사를 한다.
            return sync(fn(), 'transaction');
        }
        // 가장 바깥의 쓰기가 어디서 던지든(옵션 검사, SQL 오류, base 거부) 만든 버전은 없다.
        try {
            const [result, made] = this.write(fn, options);
            this.made = made;
            return result;
        }
        catch (err) {
            this.made = null;
            throw err;
        }
    }

    /** 가장 바깥의 쓰기. 결과와, 만든 버전(없으면 null)을 돌려준다. */
    private write<T>(fn: () => T, options: WriteOptions | undefined): [T, number | null] {
        if (this.session.viewing) throw new HistoryError('view 안에서는 쓸 수 없다. view 가 끝나면 모두 되돌려진다.');
        // 앱이 넘긴 값은 트랜잭션을 열기 전에 읽는다. 읽다가 던져도 남는 상태가 없다.
        const label = options?.label ?? null, base = options?.base;
        if (base !== undefined) whole(base, 'base');
        const d = this.d;
        return atomic(d, () => {
            if (unversioned(d, this.key)) keepRowid(d, () => absorbExternal(d, this.key));
            const boundary = pendingBoundary(d);
            let result: T;
            // writing 을 켠 뒤에는 무엇이 던져도 끈다. 켜진 채로 남으면 그 뒤의 이동과 압축이 모두 거부된다.
            this.session.writing = { key: this.key, label };
            try { result = sync(fn(), 'transaction'); }
            finally { this.session.writing = undefined; }
            checkScope(d, this.key, boundary);
            if (!unversioned(d, this.key)) return [result, null];
            // 던지면 atomic 이 이 transaction 의 쓰기를 모두 되돌린다.
            if (base !== undefined) checkBase(d, this.key, base);
            // 버전의 시각은 `fn` 이 끝난 지금 정해진다(`newVersion` 의 WHY).
            return [result, keepRowid(d, () => seal(d, this.key, 'normal', label))];
        });
    }

    versions(options: VersionsOptions = {}): Version[] {
        // 버전이 있는지 보는 조회와 목록 조회가 같은 시점을 읽게 한다(`snapshot` 의 WHY).
        return snapshot(this.d, () => this.list(options));
    }

    private list(options: VersionsOptions): Version[] {
        const d = this.d, encoding = encodingOf(d);
        const last = options.last === undefined ? undefined : whole(options.last, 'last');
        const before = options.before === undefined ? undefined : whole(options.before, 'before');
        let tip = options.pathTo === undefined ? undefined : whole(options.pathTo, 'pathTo');
        // 지금 transaction 이 이미 기록을 남겼으면, 커밋할 때 생길 버전을 넣는다. 행은 아직 만들지 않았다.
        let pending: Version | undefined;
        if (this.writing && unversioned(d, this.key)) {
            const label = this.session.writing!.label;
            pending = {
                id: nextVersion(d),
                parent: headOf(d, this.key),
                // 시각은 커밋할 때 정해진다. 여기서는 지금 시각을 넣는다.
                at: Date.now(),
                kind: 'normal',
                merged: false,
                label: label === null ? null : stored(label),
            };
            if (tip === pending.id) tip = pending.parent;
            else if (tip !== undefined) pending = undefined;
            if (pending && before !== undefined && pending.id >= before) pending = undefined;
        }
        if (tip !== undefined && tip !== 0 && parentOf(d, this.key, tip) === undefined) throw new HistoryError(`버전 ${tip} 이 없다.`);
        const count = last === undefined ? -1 : last - (pending ? 1 : 0);
        if (last === 0) return [];
        const cols = `id, parent, at, kind, merged, ${appRead('label')} AS label`;
        const cut = before === undefined ? '' : `AND id < ${INT}`;
        const params = before === undefined ? [count] : [before, count];
        // id 가 큰 것부터 읽어서 `last` 개에서 멈추고, 뒤집어서 돌려준다.
        let rows: Row[];
        if (count === 0) {
            rows = [];
        }
        else if (tip === undefined) {
            rows = d.all(`SELECT ${cols} FROM _h_versions WHERE scope = ? ${cut}
                ORDER BY id DESC LIMIT ?`, [this.key, ...params]);
        }
        else {
            // WHY: 길은 재귀 질의로 부모를 따라간다. 한 번에 한 행씩 id 가 큰 것부터 나오므로 LIMIT 에서 멈추면 그 앞은 읽지 않는다.
            rows = d.all(`WITH RECURSIVE line(id, parent, at, kind, merged, label) AS (
                    SELECT id, parent, at, kind, merged, label FROM _h_versions WHERE id = ${INT}
                    UNION ALL SELECT v.id, v.parent, v.at, v.kind, v.merged, v.label FROM _h_versions v JOIN line ON v.id = line.parent)
                SELECT ${cols} FROM line WHERE 1 ${cut} LIMIT ?`, [tip, ...params]);
        }
        const versions = (rows as unknown as (Omit<Version, 'merged' | 'label'> & { merged: number; label: string | null })[])
            .map((v): Version => ({
                id: Number(v.id),
                parent: Number(v.parent),
                at: Number(v.at),
                kind: v.kind,
                merged: Number(v.merged) === 1,
                label: readText(encoding, v.label),
            }))
            .reverse();
        if (pending) versions.push(pending);
        return versions;
    }

    changes(version: number): Change[] {
        const d = this.d;
        whole(version, 'version');
        return snapshot(d, () => changesOf(d, this.key, version, this.writing && unversioned(d, this.key) && version === nextVersion(d)));
    }

    view<T>(version: number, fn: () => T): T {
        this.idle('view');
        whole(version, 'version');
        return view(this.d, this.key, version, () => {
            // 이동이 끝난 뒤에 켠다. 켜진 동안에는 쓰기와 이동을 거부한다.
            this.session.viewing = true;
            try { return sync(fn(), 'view'); }
            finally { this.session.viewing = false; }
        });
    }

    undo(): boolean {
        this.idle('undo');
        return undo(this.d, this.key);
    }

    redo(): boolean {
        this.idle('redo');
        return redo(this.d, this.key);
    }

    goto(version: number): void {
        this.idle('goto');
        goto(this.d, this.key, version);
    }

    revert(version: number, options?: RevertOptions): number {
        this.idle('revert');
        whole(version, 'version');
        return revert(this.d, this.key, version, options?.label ?? null);
    }

    savePoint(name: string): SavePoint {
        this.idle('savePoint');
        const d = this.d;
        return keepRowid(d, () => atomic(d, () => {
            absorbExternal(d, this.key);
            const at = Date.now(), version = headOf(d, this.key);
            if (version === 0) d.run('INSERT OR IGNORE INTO _h_scopes(scope, head) VALUES (?, 0)', [this.key]);
            const id = Number(d.run(`INSERT INTO _h_savepoints (scope, version, name, at) VALUES (?, ?, ${APP_TEXT}, ?)`, [this.key, version, appText(d, name), at]).lastInsertRowid);
            // 저장된 이름을 돌려준다. savePoints() 가 돌려주는 이름과 같아야 한다.
            return { id, version, name: stored(name), at };
        }));
    }

    savePoints(): SavePoint[] {
        const encoding = encodingOf(this.d);
        return (this.d.all(`SELECT id, version, ${appRead('name')} AS name, at FROM _h_savepoints WHERE scope = ? ORDER BY id`, [this.key]) as unknown as SavePoint[])
            .map((s) => ({ id: Number(s.id), version: Number(s.version), name: readText(encoding, s.name)!, at: Number(s.at) }));
    }

    removeSavePoint(id: number): void {
        this.idle('removeSavePoint');
        const d = this.d;
        // 다른 쓰기와 같게, 연결을 직접 써서 생긴 변경을 먼저 버전으로 묶는다.
        keepRowid(d, () => atomic(d, () => {
            absorbExternal(d, this.key);
            d.run('DELETE FROM _h_savepoints WHERE id = ? AND scope = ?', [id, this.key]);
        }));
    }

    compress(level: CompressLevel, options?: CompressOptions): number {
        this.idle('compress');
        const budget = options?.maxChanges === undefined ? undefined : whole(options.maxChanges, 'maxChanges', 1);
        return compress(this.d, this.key, level, options?.olderThan, budget);
    }

    close(): void {
        this.idle('close');
        this.d.close();
    }

    private idle(what: string): void {
        if (this.session.writing) throw new HistoryError(`transaction 안에서는 ${what} 을 쓸 수 없다.`);
        if (this.session.viewing) throw new HistoryError(`view 안에서는 ${what} 을 쓸 수 없다.`);
    }
}
