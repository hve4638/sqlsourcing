import { afterEach, describe, expect, test } from 'vitest';
import { openHistory, type History, type Migration } from './index';
import { mismatches, record, tempDir, testDrivers, tree } from './test-helpers';

const migrations: Migration[] = [
    (m) => {
        m.exec(`
            CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT, body TEXT, author TEXT, status TEXT, score REAL);
            CREATE TABLE comments (id TEXT PRIMARY KEY, doc_id INTEGER REFERENCES docs (id) ON DELETE CASCADE, text TEXT);
        `);
        m.track('docs', { title: 'weak', body: 'weak', score: 'weak', status: 'keep' });
        m.track('comments', { text: 'weak' });
    },
];

describe.each(await testDrivers())('$name', ({ open }) => {
    let db: History;
    const w = (...sqls: string[]) => db.transaction(() => { for (const s of sqls) db.run(s); });
    const rows = (sql: string) => JSON.stringify(db.all(sql));
    const dump = () => rows('SELECT * FROM docs ORDER BY id') + rows('SELECT * FROM comments ORDER BY id');
    const logCount = () => db.get<{ n: number }>('SELECT count(*) AS n FROM _h_log')!.n;
    afterEach(() => db?.close());

    test('약한 압축과 강한 압축 뒤에도 남은 버전은 모두 정확하다', () => {
        const tmp = tempDir();
        try {
            const d = open(tmp.file('a.db'));
            // 외래 키 검사는 드라이버마다 기본값이 다르다. 이동마다 디스크 동기화를 기다리면 테스트가 느리다.
            d.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = OFF');
            db = openHistory(d, { migrations }); // 버전 1 은 마이그레이션
            w(`INSERT INTO docs VALUES (1, '인사', '안', 'A', 'draft', 1.0)`); // 2
            w(`UPDATE docs SET body = '안녕' WHERE id = 1`); // 3
            w(`INSERT INTO docs VALUES (2, '메모', '하', 'B', 'draft', NULL)`); // 4
            w(`UPDATE docs SET body = '안녕하' WHERE id = 1`); // 5
            w(`UPDATE docs SET author = 'C' WHERE id = 2`); // 6: 작성자, 약한 압축의 경계
            w(`UPDATE docs SET body = '안녕하세', score = 2.5 WHERE id = 1`); // 7
            w(`UPDATE docs SET body = '안녕하세요', title = '인사말', score = 1.0 WHERE id = 1`); // 8
            w(`INSERT INTO comments VALUES ('c1', 1, '좋아요')`, `INSERT INTO comments VALUES ('c2', 1, '굿')`); // 9
            w(`UPDATE docs SET status = 'done' WHERE id = 1`); // 10: 강한 압축의 경계
            w(`UPDATE docs SET body = body || '!'`); // 11: 여러 행
            w(`DELETE FROM docs WHERE id = 1`); // 12: 댓글 연쇄 삭제
            w(`INSERT OR REPLACE INTO docs VALUES (2, '메모2', '새로', 'B', 'draft', NULL)`); // 13
            w(`INSERT INTO docs VALUES (2, 'x', '덮어씀', 'B', 'draft', NULL) ON CONFLICT (id) DO UPDATE SET body = excluded.body`); // 14
            const other = open(tmp.file('a.db'));
            other.run(`UPDATE docs SET body = '밖에서' WHERE id = 2`); // 라이브러리 밖의 쓰기
            other.close();
            db.goto(5); // 밖의 쓰기를 15 로 묶은 뒤 5 로 간다
            w(`UPDATE docs SET body = '갈래' WHERE id = 1`); // 16: 5 에서 갈라진 가지
            db.goto(15);

            expect(tree(db)).toBe('1<-0 2<-1 3<-2 4<-3 5<-4 6<-5 7<-6 8<-7 9<-8 10<-9 11<-10 12<-11 13<-12 14<-13 15<-14 16<-5');
            expect(logCount()).toBe(20);
            const want = record(db, dump);

            expect(db.compress('weak')).toBe(7);
            expect(tree(db)).toBe('1<-0 3<-1 5<-3 8<-5 9<-8 11<-9 12<-11 15<-12 16<-5');
            expect(logCount()).toBe(14);
            expect(mismatches(db, dump, want)).toEqual([]);

            expect(db.compress('strong')).toBe(1);
            expect(tree(db)).toBe('1<-0 3<-1 5<-3 9<-5 11<-9 12<-11 15<-12 16<-5');
            expect(mismatches(db, dump, want)).toEqual([]);
            // 점수는 1.0 -> 2.5 -> 1.0 으로 돌아와서 합친 기록에 남지 않는다.
            expect(rows('SELECT op, changes FROM _h_log WHERE version = 9 ORDER BY id')).not.toContain('score');
            expect(db.compress('strong')).toBe(0);
        }
        finally {
            tmp.remove();
        }
    });

    test('이름 붙인 버전과 현재 위치는 사라지지 않는다', () => {
        db = openHistory(open(), { migrations });
        w(`INSERT INTO docs VALUES (1, '가', '', 'A', 's', NULL)`); // 2
        for (const body of ['a', 'b', 'c', 'd', 'e']) w(`UPDATE docs SET body = '${body}' WHERE id = 1`); // 3..7
        db.goto(4);
        const saved = db.savePoint('중간');
        db.goto(6);
        const want = record(db, dump);
        db.compress('weak');
        const ids = db.versions().map((v) => v.id);
        expect(ids).toContain(saved.version);
        expect(ids).toContain(6);
        expect(ids).toEqual([1, 4, 6, 7]);
        expect(db.head).toBe(6);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('olderThan 보다 최근 버전은 합치지 않는다', () => {
        db = openHistory(open(), { migrations });
        w(`INSERT INTO docs VALUES (1, '가', '', 'A', 's', NULL)`); // 2
        for (const body of ['a', 'b', 'c', 'd']) w(`UPDATE docs SET body = '${body}' WHERE id = 1`); // 3..6
        expect(db.compress('weak', { olderThan: 60_000 })).toBe(0);
        // 4 까지를 한 시간 전에 만든 것으로 바꾼다.
        db.transaction(() => db.run('UPDATE _h_versions SET at = at - 3600000 WHERE id <= 4'));
        const want = record(db, dump);
        expect(db.compress('weak', { olderThan: 60_000 })).toBe(2);
        expect(db.versions().map((v) => v.id)).toEqual([1, 4, 5, 6]);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('시계가 뒤로 가도 olderThan 보다 최근인 버전은 사라지지 않는다', () => {
        const d = open();
        db = openHistory(d, { migrations: [(m) => {
            m.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);
            m.track('t', { v: 'weak' });
        }] });
        db.run(`INSERT INTO t VALUES (1, 'a')`);
        db.run(`UPDATE t SET v = 'b'`);
        db.run(`UPDATE t SET v = 'c'`);
        const [, first, second, third] = db.versions().map((v) => v.id);
        // 가운데 버전은 방금 만들었고, 그 자식은 시계가 뒤로 가서 1시간 전으로 찍혔다.
        const now = Date.now();
        d.run('UPDATE _h_versions SET at = ? WHERE id = ?', [now - 7_200_000, first!]);
        d.run('UPDATE _h_versions SET at = ? WHERE id = ?', [now, second!]);
        d.run('UPDATE _h_versions SET at = ? WHERE id = ?', [now - 3_600_000, third!]);
        expect(db.compress('weak', { olderThan: 60_000 })).toBe(0);
        expect(db.versions().map((v) => v.id)).toContain(second);
    });

    test('되돌린 뒤에 압축해도 다시 실행이 같은 가지로 간다', () => {
        db = openHistory(open(), { migrations });
        w(`INSERT INTO docs VALUES (1, '가', '', 'A', 's', NULL)`); // 2
        w(`UPDATE docs SET author = 'B' WHERE id = 1`); // 3: 경계
        w(`UPDATE docs SET body = 'a' WHERE id = 1`); // 4
        w(`UPDATE docs SET body = 'b' WHERE id = 1`); // 5
        db.goto(3);
        w(`UPDATE docs SET author = 'C' WHERE id = 1`); // 6: 새 가지
        db.goto(4);
        db.undo(); // 4 를 떠나 3 으로
        db.compress('weak'); // 다시 실행이 향하던 4 가 5 로 합쳐진다. 3 은 갈림길이자 현재 위치라서 남는다.
        expect(db.versions().map((v) => v.id)).toEqual([1, 2, 3, 5, 6]);
        expect(db.redo()).toBe(true);
        expect(db.head).toBe(5);
    });

    test('표시가 없는 갈림길에서 다시 실행이 고르는 가지는 압축해도 그대로다', () => {
        db = openHistory(open(), { migrations });
        w(`INSERT INTO docs VALUES (1, '가', '', 'A', 's', NULL)`); // 2: 갈림길
        w(`UPDATE docs SET body = 'a' WHERE id = 1`); // 3: 오래된 가지
        db.goto(2);
        w(`UPDATE docs SET body = 'b' WHERE id = 1`); // 4: 새 가지
        db.goto(3);
        w(`UPDATE docs SET body = 'aa' WHERE id = 1`); // 5: 오래된 가지를 이어 쓴다
        w(`UPDATE docs SET author = 'B' WHERE id = 1`); // 6: 경계
        // goto 는 다시 실행 표시를 남기지 않는다. 2 에서는 가장 최근 자식인 4 로 간다.
        db.goto(2);
        expect(db.redo()).toBe(true);
        expect(db.head).toBe(4);
        db.goto(2);
        // 3 이 5 로 합쳐져서 2 의 자식이 4 와 5 가 된다.
        expect(db.compress('weak')).toBe(1);
        expect(tree(db)).toBe('1<-0 2<-1 4<-2 5<-2 6<-5');
        expect(db.redo()).toBe(true);
        expect(db.head).toBe(4);
        // 갈림길에서 새로 쓰면 그 가지로 간다.
        db.goto(2);
        w(`UPDATE docs SET body = 'c' WHERE id = 1`); // 7
        db.goto(2);
        expect(db.redo()).toBe(true);
        expect(db.head).toBe(7);
    });

    test('경계가 되는 변경이 버전 안에서 서로 지워져도, 합친 뒤에 경계로 남는다', () => {
        db = openHistory(open(), { migrations });
        w(`INSERT INTO docs VALUES (1, '가', '', 'A', 'open', NULL), (2, '나', '', 'A', 'open', NULL)`); // 2
        w(`UPDATE docs SET body = 'a' WHERE id = 1`); // 3
        // 4: keep 열을 바꿨다가 되돌리고, 다른 문서의 weak 열을 바꾼다.
        w(`UPDATE docs SET status = 'approved' WHERE id = 1`, `UPDATE docs SET status = 'open' WHERE id = 1`, `UPDATE docs SET body = 'x' WHERE id = 2`);
        w(`UPDATE docs SET body = 'y' WHERE id = 2`); // 5
        // 6: 행을 넣었다가 지운다. 행 추가와 삭제는 keep 등급이다.
        w(`INSERT INTO docs VALUES (3, '다', '', 'A', 'open', NULL)`, `DELETE FROM docs WHERE id = 3`, `UPDATE docs SET body = 'z' WHERE id = 2`);
        w(`UPDATE docs SET body = 'zz' WHERE id = 2`); // 7
        // 8: 지정 없는 열(author)을 바꿨다가 되돌린다. 약한 압축의 경계다.
        w(`UPDATE docs SET author = 'B' WHERE id = 1`, `UPDATE docs SET author = 'A' WHERE id = 1`, `UPDATE docs SET body = 'q' WHERE id = 2`);
        w(`UPDATE docs SET body = 'qq' WHERE id = 2`); // 9
        w(`UPDATE docs SET status = 'done' WHERE id = 2`); // 10: 현재 위치
        const want = record(db, dump);

        // 2 는 3 으로, 4 는 5 로, 6 은 7 로, 8 은 9 로 합쳐진다. 4, 6, 8 의 경계는 5, 7, 9 가 이어받는다.
        expect(db.compress('weak')).toBe(4);
        expect(db.versions().map((v) => v.id)).toEqual([1, 3, 5, 7, 9, 10]);
        expect(db.compress('weak')).toBe(0);
        // 강한 압축에서는 8 의 변경이 경계가 아니다. 7 이 9 로 합쳐진다. 4 와 6 의 경계는 남는다.
        expect(db.compress('strong')).toBe(1);
        expect(db.versions().map((v) => v.id)).toEqual([1, 3, 5, 9, 10]);
        expect(db.compress('strong')).toBe(0);
        expect(mismatches(db, dump, want)).toEqual([]);
    });

    test('기록이 십만 줄이 넘는 버전도 합치고 이동한다', () => {
        db = openHistory(open(), { migrations });
        const base = db.head;
        // 문장 하나가 150000행을 넣는다. 행마다 기록이 한 줄 생긴다.
        w(`WITH RECURSIVE n (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 150000)
            INSERT INTO docs (id, title) SELECT i, 't' FROM n`);
        w(`UPDATE docs SET body = 'x' WHERE id = 1`);
        const count = () => rows(`SELECT count(*) AS n, count(body) AS bodies FROM docs`);
        expect(db.compress('strong')).toBe(1);
        expect(logCount()).toBe(150000);
        db.goto(base);
        expect(count()).toBe('[{"n":0,"bodies":0}]');
        expect(db.redo()).toBe(true);
        expect(count()).toBe('[{"n":150000,"bodies":1}]');
    }, 120_000);

    test('0.0 을 다른 값으로 고쳤다가 -0.0 으로 고친 버전을 합쳐도 처음의 0.0 으로 되돌아간다', () => {
        // WHY: REAL 열은 정수로 나타낼 수 있는 실수를 정수로 저장해서 -0.0 의 부호를 잃는다. 타입이 없는 열은 그대로 둔다.
        db = openHistory(open(), { migrations: [(m) => {
            m.exec(`CREATE TABLE marks (id INTEGER PRIMARY KEY, score, note TEXT)`);
            m.track('marks');
        }] });
        // SQL 에서는 실수 0 의 부호가 드러나지 않는다. JS 로 읽어서 본다.
        const sign = () => db.all<{ score: number }>(`SELECT score FROM marks ORDER BY id`).map((r) => (Object.is(r.score, -0) ? '-0' : String(r.score)));
        w(`INSERT INTO marks (id, score) VALUES (1, 0.0), (2, -0.0), (3, 2.5)`);
        // 이름 붙인 버전은 합쳐지지 않는다.
        const base = db.savePoint('처음').version;
        expect(sign()).toEqual(['0', '-0', '2.5']);
        w(`UPDATE marks SET score = 1.5 WHERE id IN (1, 2)`, `UPDATE marks SET score = 9.5 WHERE id = 3`);
        w(`UPDATE marks SET score = -0.0 WHERE id = 1`, `UPDATE marks SET score = 0.0 WHERE id = 2`, `UPDATE marks SET score = 2.5 WHERE id = 3`);
        w(`UPDATE marks SET note = '끝' WHERE id = 1`);
        const tip = db.head;
        expect(sign()).toEqual(['-0', '0', '2.5']);
        expect(db.compress('strong')).toBe(2);
        // 처음과 끝이 같은 값(2.5)은 합친 기록에서 빠진다. 양끝이 0 인 열은 부호가 다를 수 있어서 남는다.
        expect(rows(`SELECT pk FROM _h_log WHERE version = ${tip} AND json_type(changes, '$.score') IS NOT NULL ORDER BY pk`)).toBe('[{"pk":"[1]"},{"pk":"[2]"}]');
        db.goto(base);
        expect(sign()).toEqual(['0', '-0', '2.5']);
        db.goto(tip);
        expect(sign()).toEqual(['-0', '0', '2.5']);
    });
});
