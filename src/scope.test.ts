import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { ConflictError, HistoryError, openHistory, type Migration } from './index';
import { openTestDriver } from './regression-test-helpers';

const dir = mkdtempSync(join(tmpdir(), 'sqlsourcing-scope-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const schema: Migration = m => {
    m.exec(`
        CREATE TABLE items(bucket TEXT NOT NULL, id INTEGER, title TEXT, PRIMARY KEY(bucket, id));
        CREATE TABLE features(bucket TEXT NOT NULL, id INTEGER, PRIMARY KEY(bucket, id));
        CREATE TABLE buckets(id TEXT PRIMARY KEY);
        CREATE TABLE tags(id TEXT PRIMARY KEY);
        CREATE TABLE settings(id INTEGER PRIMARY KEY);
        CREATE TABLE images(id TEXT PRIMARY KEY, content BLOB);
    `);
    m.trackScoped('items', { column: 'BUCKET' }, { title: 'weak' });
    m.trackScoped('features', { column: 'bucket' });
    m.trackScoped('buckets', { name: 'catalog' });
    m.trackScoped('tags', { name: 'catalog' });
    m.track('settings');
};
async function setup(path = ':memory:') {
    const driver = await openTestDriver(path);
    const db = openHistory(driver, { migrations: [schema] });
    const a = db.scope('취미'), b = db.scope('쇼핑');
    const titles = () => db.all<{ title: string }>('SELECT title FROM items ORDER BY title').map(r => r.title);
    return { driver, db, a, b, titles };
}
const insert = 'INSERT INTO items VALUES (?, 1, ?)';

describe('네임스페이스', () => {
    test('행과 테이블의 소속을 함께 쓰고, 추적하지 않는 이미지는 이동 후에도 남는다', async () => {
        const { db, a, b, titles } = await setup();
        const catalog = db.scope('catalog');
        catalog.transaction(() => {
            catalog.run("INSERT INTO buckets VALUES ('취미')");
            catalog.run("INSERT INTO tags VALUES ('tag')");
        });
        db.run('INSERT INTO settings VALUES(1)');
        const initial = db.head;
        a.transaction(() => {
            a.run("INSERT INTO images VALUES ('pic', x'ff')");
            a.run(insert, ['취미', '피아노']);
            db.scope('취미').run("INSERT INTO features VALUES('취미', 1)");
            expect(a.changes(a.head)).toHaveLength(2);
            expect(a.versions({ pathTo: a.head })[0]?.label).toBe('추가');
            expect(b.versions()).toEqual([]);
            expect(b.head).toBe(0);
        }, { label: '추가' });
        const piano = a.head;
        b.run(insert, ['쇼핑', '카메라']);
        const camera = b.head;
        expect(a.undo()).toBe(true);
        expect(titles()).toEqual(['카메라']);
        expect(db.all('SELECT * FROM features')).toEqual([]);
        expect(db.all('SELECT id FROM images')).toEqual([{ id: 'pic' }]);
        expect(b.head).toBe(camera);
        expect(a.redo()).toBe(true);
        expect(a.head).toBe(piano);
        a.view(0, () => {
            expect(titles()).toEqual(['카메라']);
            expect(b.head).toBe(camera);
            expect(() => b.undo()).toThrow(HistoryError);
            expect(() => b.run('DELETE FROM items')).toThrow(HistoryError);
        });
        expect(titles()).toEqual(['카메라', '피아노']);
        a.goto(0);
        a.run(insert, ['취미', '기타']);
        const guitar = a.head;
        a.goto(piano);
        expect(titles()).toEqual(['카메라', '피아노']);
        a.undo();
        b.undo();
        expect(a.redo()).toBe(true);
        expect(a.head).toBe(piano);
        expect(b.redo()).toBe(true);
        a.goto(guitar);
        expect(titles()).toEqual(['기타', '카메라']);
        expect(b.head).toBe(camera);
        expect(db.head).toBe(initial);
        catalog.undo();
        expect(db.all('SELECT * FROM buckets')).toEqual([]);
        expect(db.all('SELECT * FROM tags')).toEqual([]);
        expect(titles()).toEqual(['기타', '카메라']);
        expect(db.all('SELECT * FROM settings')).toHaveLength(1);
    });

    test('다른 소속 쓰기, 소속 변경, 여러 소속이 섞인 쓰기는 모두 되돌린다', async () => {
        const { db, a, b, titles } = await setup();
        a.run(insert, ['취미', 'A']);
        b.run(insert, ['쇼핑', 'B']);
        const heads = [a.head, b.head];
        expect(() => a.run('DELETE FROM items')).toThrow(HistoryError);
        expect(() => a.run("DELETE FROM items WHERE bucket='쇼핑'")).toThrow(HistoryError);
        expect(() => db.run("DELETE FROM items WHERE bucket='취미'")).toThrow(HistoryError);
        expect(() => a.run("UPDATE items SET bucket='다른' WHERE bucket='취미'")).toThrow();
        expect(() => a.transaction(() => {
            a.run("UPDATE items SET title='C' WHERE bucket='취미'");
            a.run('INSERT INTO settings VALUES(9)');
        })).toThrow(HistoryError);
        expect(() => a.transaction(() => b.run("DELETE FROM items WHERE bucket='쇼핑'"))).toThrow(HistoryError);
        expect(titles()).toEqual(['A', 'B']);
        expect([a.head, b.head]).toEqual(heads);
        expect(db.all('SELECT * FROM settings')).toEqual([]);
        expect(a.lastWrite).toBeNull();
    });

    test('서로 다른 이력의 버전과 저장점을 구분한다', async () => {
        const { db, a, b, titles } = await setup();
        a.run(insert, ['취미', 'A']);
        const first = a.head;
        b.run(insert, ['쇼핑', 'B']);
        const other = b.head, saved = b.savePoint('B');
        for (const fn of [() => a.goto(other), () => a.view(other, () => 1), () => a.changes(other),
            () => a.versions({ pathTo: other }), () => a.revert(other), () => db.goto(first)]) {
            expect(fn).toThrow(HistoryError);
        }
        expect(() => a.run("DELETE FROM items WHERE bucket='취미'", [], { base: other })).toThrow(ConflictError);
        a.removeSavePoint(saved.id);
        expect(a.savePoints()).toEqual([]);
        expect(b.savePoints()).toEqual([saved]);
        a.run("UPDATE items SET title='C' WHERE bucket='취미'", [], { base: first });
        expect(a.versions({ before: a.head, last: 1 }).map(v => v.id)).toEqual([first]);
        a.revert(a.head);
        expect(titles()).toEqual(['A', 'B']);
        expect(b.head).toBe(other);
    });

    test('압축 후에도 시작점에서 선택한 가지와 다른 이력의 모든 버전이 남는다', async () => {
        const { a, b, titles } = await setup();
        a.run(insert, ['취미', 'A']);
        b.run(insert, ['쇼핑', 'B']);
        a.run("UPDATE items SET title='C' WHERE bucket='취미'");
        const tip = a.head;
        b.run("UPDATE items SET title='D' WHERE bucket='쇼핑'");
        const before = b.versions();
        a.goto(0);
        a.run(insert, ['취미', 'X']);
        a.goto(tip);
        a.undo();
        a.undo();
        expect(a.compress('weak')).toBe(1);
        expect(a.redo()).toBe(true);
        expect(a.head).toBe(tip);
        expect(titles()).toEqual(['C', 'D']);
        expect(b.versions()).toEqual(before);
        expect(b.undo()).toBe(true);
        expect(titles()).toEqual(['B', 'C']);
    });

    test('다른 연결과 밖의 쓰기를 소속별로 구분하고 마이그레이션 경계를 둔다', async () => {
        const path = join(dir, 'shared.db');
        const { a, b, titles } = await setup(path);
        const { driver, a: second, b: shopping } = await setup(path);
        driver.exec("INSERT INTO items VALUES ('취미',1,'A'),('쇼핑',1,'B')");
        const point = a.savePoint('A');
        expect(second.head).toBe(point.version);
        expect(a.versions()[0]?.kind).toBe('external');
        expect(b.head).toBe(0);
        second.run("UPDATE items SET title='C' WHERE bucket='취미'");
        expect(a.head).toBe(second.head);
        expect(shopping.head).toBe(0);
        b.view(0, () => expect(titles()).toEqual(['C']));
        expect(titles()).toEqual(['B', 'C']);
        const old = a.head;
        const next = openHistory(await openTestDriver(path), {
            migrations: [schema, m => m.exec('ALTER TABLE items ADD COLUMN priority INTEGER')],
        });
        expect(next.scope('쇼핑').versions().map(v => v.kind)).toEqual(['external', 'migration']);
        expect(a.undo()).toBe(false);
        expect(b.undo()).toBe(false);
        expect(() => a.goto(old)).toThrow(HistoryError);
        b.run("UPDATE items SET title='Z' WHERE bucket='쇼핑'");
        expect(shopping.undo()).toBe(true);
        expect(titles()).toEqual(['B', 'C']);
    });
});

test('기존 형식의 현재 위치, 저장점, redo, 밖의 쓰기를 기본 이력으로 이어 간다', async () => {
    const driver = await openTestDriver();
    driver.exec(readFileSync(new URL('./fixtures/v1-nocase.sql', import.meta.url), 'utf8'));
    driver.exec(`
        UPDATE _h_meta SET value='2' WHERE key='format';
        INSERT INTO docs VALUES ('second');
        UPDATE _h_log SET version=2;
        INSERT INTO _h_versions(parent, at, kind) VALUES (1, 1, 'normal');
        UPDATE _h_meta SET value='2' WHERE key='head';
        INSERT INTO _h_savepoints(version, name, at) VALUES (2, 'tag', 1);
        INSERT INTO docs VALUES ('third');
    `);
    const db = openHistory(driver, { migrations: [() => {}] });
    expect(db.head).toBe(2);
    expect(db.savePoints()[0]?.version).toBe(2);
    expect(db.undo()).toBe(true);
    expect(db.head).toBe(2);
    expect(db.undo()).toBe(true);
    expect(db.undo()).toBe(false);
    expect(db.redo()).toBe(true);
    expect(db.redo()).toBe(true);
    expect(db.all('SELECT * FROM docs')).toHaveLength(3);
    expect(db.scope('').versions()).toEqual([]);
});

test('REPLACE로 다른 버킷의 행이 사라질 수 있는 쓰기와 이동을 거부한다', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY, owner TEXT, slug TEXT UNIQUE ON CONFLICT REPLACE)');
        m.trackScoped('docs', { column: 'owner' });
    }] });
    const a = db.scope('a'), b = db.scope('b');
    a.run("INSERT INTO docs VALUES (1,'a','x')");
    const tip = a.head;
    expect(() => b.run("INSERT INTO docs VALUES (2,'b','x')")).toThrow(HistoryError);
    a.undo();
    b.run("INSERT INTO docs VALUES (2,'b','x')");
    expect(() => a.redo()).toThrow();
    expect(() => a.view(tip, () => 1)).toThrow();
    expect(db.all('SELECT id FROM docs')).toEqual([{ id: 2 }]);
    expect(a.head).toBe(0);
});

test('외래 키가 다른 이력을 가리킬 때 이동과 연쇄 삭제를 거부한다', async () => {
    const driver = await openTestDriver();
    driver.exec('PRAGMA foreign_keys=ON');
    const db = openHistory(driver, { migrations: [m => {
        m.exec('CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent ON DELETE CASCADE)');
        m.trackScoped('parent', { name: 1 });
        m.trackScoped('child', { name: 2 });
    }] });
    const parent = db.scope(1), child = db.scope(2);
    parent.run('INSERT INTO parent VALUES(1)');
    child.run('INSERT INTO child VALUES(1)');
    expect(() => parent.undo()).toThrow(HistoryError);
    expect(() => parent.run('DELETE FROM parent')).toThrow(HistoryError);
    expect(db.all('SELECT * FROM child')).toHaveLength(1);
    child.undo();
    expect(parent.undo()).toBe(true);
});

test('소속 값의 타입과 글의 바이트를 구별한다', async () => {
    const driver = await openTestDriver();
    driver.exec("PRAGMA encoding='UTF-16le'");
    const db = openHistory(driver, { migrations: [m => {
        m.exec('CREATE TABLE rows(id INTEGER PRIMARY KEY, owner)');
        m.trackScoped('rows', { column: 'owner' });
    }] });
    db.scope(1).run('INSERT INTO rows VALUES(1, 1)');
    db.scope('1').run("INSERT INTO rows VALUES(2, '1')");
    db.scope('한글').run("INSERT INTO rows VALUES(3, '한글')");
    expect(db.scope(1n).undo()).toBe(true);
    expect(db.all('SELECT id FROM rows ORDER BY id')).toEqual([{ id: 2 }, { id: 3 }]);
    expect(() => db.scope('1').run("UPDATE rows SET owner=1 WHERE id=2")).toThrow();
    expect(() => db.run('INSERT INTO rows VALUES(4, NULL)')).toThrow();
    expect(() => db.scope(Number.MAX_SAFE_INTEGER + 1)).toThrow(HistoryError);
});

test('소속 열을 지우거나 잘못 등록한 마이그레이션은 되돌린다', async () => {
    const { driver, a } = await setup();
    const bad: Migration = m => m.trackScoped('items', { column: 'missing' });
    expect(() => openHistory(driver, { migrations: [schema, bad] })).toThrow(HistoryError);
    a.run(insert, ['취미', 'A']);
    expect(a.undo()).toBe(true);
});
