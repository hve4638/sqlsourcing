import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test('strong compression keeps edits to a column named __proto__', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, __proto__ TEXT); INSERT INTO docs VALUES (1, 'draft')");
        m.track('docs', { __PROTO__: 'keep' });
    }] });
    db.run("UPDATE docs SET __proto__ = 'review'");
    const review = db.head;
    db.run("UPDATE docs SET __proto__ = 'approved'");
    expect(db.compress('strong')).toBe(0);
    db.goto(review);
    expect(db.get('SELECT __proto__ AS stage FROM docs')).toEqual({ stage: 'review' });
});

test('a case-only column rename preserves the review step during strong compression', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [
        m => {
            m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, status TEXT); INSERT INTO docs VALUES (1, 'draft')");
            m.track('docs', { status: 'keep' });
        },
        m => m.exec('ALTER TABLE docs RENAME COLUMN status TO STATUS'),
    ] });
    db.run("UPDATE docs SET status = 'review'");
    const review = db.head;
    db.run("UPDATE docs SET status = 'approved'");
    db.compress('strong');
    db.goto(review);
    expect(db.get('SELECT status AS status FROM docs')).toEqual({ status: 'review' });
});

test('repeating strong compression preserves the version before a keep-column edit', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT, status TEXT);
                INSERT INTO docs VALUES (1, 'draft', 'open'), (2, 'note', 'open')`);
        m.track('docs', { body: 'weak', status: 'keep' });
    }] });
    db.run("UPDATE docs SET body = 'review copy' WHERE id = 1");
    const beforeReview = db.head;
    db.transaction(() => {
        db.run("UPDATE docs SET status = 'approved' WHERE id = 1");
        db.run("UPDATE docs SET status = 'open' WHERE id = 1");
        db.run("UPDATE docs SET body = 'review note' WHERE id = 2");
    });
    db.run("UPDATE docs SET body = 'edited note' WHERE id = 2");

    expect(db.compress('strong')).toBe(1);
    expect(db.versions().map(v => v.id)).toContain(beforeReview);
    expect(db.compress('strong')).toBe(0);
    db.goto(beforeReview);
    expect(db.get('SELECT body FROM docs WHERE id = 2')).toEqual({ body: 'note' });
});

test('compressed files advertised as format 1 contain only replayable row changes', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec("CREATE TABLE docs(id INTEGER PRIMARY KEY, status TEXT); INSERT INTO docs VALUES (1, 'open'), (2, 'open')");
        m.track('docs', { status: 'keep' });
    }] });
    db.transaction(() => {
        db.run("UPDATE docs SET status = 'closed' WHERE id = 1");
        db.run("UPDATE docs SET status = 'open' WHERE id = 1");
    });
    db.run('UPDATE docs SET id = 3 WHERE id = 2');
    expect(db.compress('strong')).toBe(1);
    // Format 1 readers send each update, including its table name, to the replay engine.
    expect(db.all(`SELECT tbl, changes FROM _h_log
        WHERE (SELECT value FROM _h_meta WHERE key = 'format') = '1'
        AND op = 'u' AND changes = '{}'`)).toEqual([]);
});
