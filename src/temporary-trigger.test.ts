import { expect, test } from 'vitest';
import { openHistory } from './index';
import { openTestDriver } from './regression-test-helpers';

test.each(['queue', 'docs'])('undo refreshes the local preview through temp.%s', async queue => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`
            CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
            INSERT INTO docs VALUES (1, 'draft');
            CREATE TABLE search AS SELECT title FROM main.docs;
            CREATE TEMP TABLE ${queue} AS SELECT title FROM main.search;
            CREATE TEMP TABLE preview AS SELECT title FROM main.search;
            CREATE TRIGGER reindex AFTER UPDATE ON main.docs
              BEGIN UPDATE search SET title = NEW.title; END;
            CREATE TEMP TRIGGER enqueue AFTER UPDATE ON main.search
              BEGIN UPDATE ${queue} SET title = NEW.title; END;
            CREATE TEMP TRIGGER render AFTER UPDATE ON temp.${queue}
              BEGIN UPDATE preview SET title = NEW.title; END;
        `);
        m.track('docs');
        m.replayTrigger('reindex');
    }] });
    const preview = () => db.get('SELECT title FROM temp.preview');
    db.run("UPDATE main.docs SET title = 'published'");
    expect(preview()).toEqual({ title: 'published' });
    expect(db.undo()).toBe(true);
    expect(db.get(`SELECT title FROM temp.${queue}`)).toEqual({ title: 'draft' });
    expect(preview()).toEqual({ title: 'draft' });
});

test.each(['queue', 'docs'])('undo refreshes the preview on an attached table aux.%s', async queue => {
    const driver = await openTestDriver();
    driver.exec("ATTACH ':memory:' AS aux");
    const db = openHistory(driver, { migrations: [m => {
        m.exec(`
            CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT);
            INSERT INTO docs VALUES (1, 'draft');
            CREATE TABLE search AS SELECT title FROM main.docs;
            CREATE TABLE aux.jobs AS SELECT title FROM main.docs;
            CREATE TABLE aux.${queue} AS SELECT title FROM main.docs;
            CREATE TEMP TABLE preview AS SELECT title FROM main.docs;
            CREATE TRIGGER reindex AFTER UPDATE ON main.docs
              BEGIN UPDATE search SET title = NEW.title; END;
            CREATE TEMP TRIGGER enqueue AFTER UPDATE ON main.search
              BEGIN UPDATE jobs SET title = NEW.title; END;
            CREATE TRIGGER aux.deliver AFTER UPDATE ON jobs
              BEGIN UPDATE ${queue} SET title = NEW.title; END;
            CREATE TEMP TRIGGER render AFTER UPDATE ON aux.${queue}
              BEGIN UPDATE preview SET title = NEW.title; END;
        `);
        m.track('docs');
        m.replayTrigger('reindex');
    }] });
    const preview = () => db.get('SELECT title FROM temp.preview');
    db.run("UPDATE main.docs SET title = 'published'");
    expect(preview()).toEqual({ title: 'published' });
    expect(db.undo()).toBe(true);
    expect(db.get(`SELECT title FROM aux.${queue}`)).toEqual({ title: 'draft' });
    expect(preview()).toEqual({ title: 'draft' });
});

test('redo restores writes made by a connection-local audit trigger once', async () => {
    const db = openHistory(await openTestDriver(), { migrations: [m => {
        m.exec(`
            CREATE TABLE docs(id INTEGER PRIMARY KEY);
            CREATE TABLE audit(id INTEGER PRIMARY KEY);
            CREATE TEMP TRIGGER log_insert AFTER INSERT ON main.docs
            BEGIN INSERT INTO audit VALUES (NEW.id); END;
        `);
        m.track('docs');
        m.track('audit');
    }] });
    db.run('INSERT INTO docs VALUES (7)');
    db.undo();
    db.redo();
    expect(db.all('SELECT id FROM audit')).toEqual([{ id: 7 }]);
});
