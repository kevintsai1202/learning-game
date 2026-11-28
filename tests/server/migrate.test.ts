/**
 * SQLite / Cloudflare D1 資料表初始化與限制驗證：
 * 驗證 migrate() 可重複執行（冪等）、所有資料表與欄位存在、唯一鍵／CHECK／外鍵 CASCADE 行為正確。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, resetDb, type Db } from '../../server/db';
import { openDb } from '../../server/sqliteNode';
import { lookupToken } from '../../server/tokens';
import { tokenHash } from '../../server/auth';

let db: Db;
beforeAll(async () => {
  db = await openDb({});
  await migrate(db);
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await resetDb(db);
});

/** 測試資料的時間 */
const T = '2026-10-03T08:00:00.000Z';

describe('SQLite / D1 資料表結構與約束', () => {
  it('migrate 可重複執行（冪等），並建立完整資料表與版本 17', async () => {
    await migrate(db);
    const ver = (await db.query<{ v: number }>('SELECT max(version) AS v FROM schema_migrations'))[0].v;
    expect(ver).toBe(17);
    const tables = (
      await db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    ).map((r) => r.name);
    for (const expected of [
      'users',
      'rooms',
      'accounts',
      'applied_ops',
      'tokens',
      'gifts',
      'email_tokens',
      'user_google_links',
      'class_members',
      'claim_codes',
      'rewards',
      'class_packs',
      'ai_usage',
      'ai_reports',
      'visits',
      'ai_jobs',
    ]) {
      expect(tables).toContain(expected);
    }
  });

  it('大人帳號至少要有一個身分；帳號名稱與 email 不分大小寫不能重複；沒有密碼也可以（L1）', async () => {
    await expect(
      db.query('INSERT INTO users (id, username, username_key, password_hash, is_parent, is_teacher, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        'u2',
        'nobody',
        'nobody',
        'h',
        false,
        false,
        T,
      ]),
    ).rejects.toThrow();

    await db.query('INSERT INTO users (id, username, username_key, password_hash, email, is_parent, is_teacher, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      'u3',
      'Mom',
      'mom',
      null,
      'mom@example.com',
      true,
      false,
      T,
    ]);
    await expect(
      db.query('INSERT INTO users (id, username, username_key, password_hash, email, is_parent, is_teacher, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        'u4',
        'MOM',
        'mom',
        'h',
        'other@example.com',
        true,
        false,
        T,
      ]),
    ).rejects.toThrow();
    await expect(
      db.query('INSERT INTO users (id, username, username_key, password_hash, email, is_parent, is_teacher, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        'u5',
        'Dad',
        'dad',
        'h',
        'MOM@example.com',
        true,
        false,
        T,
      ]),
    ).rejects.toThrow();
  });

  it('外鍵 CASCADE：刪除大人帳號或班級會連帶刪除相關 Google 綁定、連結卡、獎勵與成員資格', async () => {
    await db.query('INSERT INTO users (id, username, username_key, password_hash, email, is_parent, is_teacher, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      't1',
      'Teacher',
      'teacher',
      'h',
      't@example.com',
      false,
      true,
      T,
    ]);
    await db.query('INSERT INTO user_google_links (google_sub, user_id, email, linked_at) VALUES (?, ?, ?, ?)', ['g1', 't1', 't@example.com', T]);
    await db.query('INSERT INTO rooms (code, name, owner_id, created_at) VALUES (?, ?, ?, ?)', ['654321', '二年一班', 't1', T]);
    await db.query(
      'INSERT INTO accounts (id, room_code, nickname, nickname_key, pin_hash, profile, rev, created_at, last_seen) VALUES (?, NULL, ?, ?, NULL, ?, 1, ?, ?)',
      ['acc1', '小安', '小安', '{"name":"小安"}', T, T],
    );
    await db.query('INSERT INTO class_members (account_id, room_code, nickname, nickname_key, joined_at) VALUES (?, ?, ?, ?, ?)', ['acc1', '654321', '小安', '小安', T]);
    await db.query('INSERT INTO claim_codes (code_hash, account_id, room_code, expires_at, created_at) VALUES (?, ?, ?, ?, ?)', ['c1', 'acc1', '654321', T, T]);
    await db.query('INSERT INTO rewards (id, room_code, to_id, coins, item_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)', ['r1', '654321', 'acc1', 10, T]);
    await db.query("INSERT INTO tokens (token_hash, kind, room_code, account_id, via, expires_at) VALUES (?, 'kid', '654321', 'acc1', 'class', '2027-01-01T00:00:00Z')", [
      tokenHash('kid-token-0000000000'),
    ]);

    const who = await lookupToken(db, 'kid-token-0000000000', new Date('2026-10-04T00:00:00Z'));
    expect(who).toMatchObject({ kind: 'kid', rooms: ['654321'], tokenRoom: '654321', accountId: 'acc1' });

    // 同一班暱稱不能重複
    await db.query(
      'INSERT INTO accounts (id, room_code, nickname, nickname_key, pin_hash, profile, rev, created_at, last_seen) VALUES (?, NULL, ?, ?, NULL, ?, 1, ?, ?)',
      ['acc2', '小美', '小美', '{}', T, T],
    );
    await expect(
      db.query('INSERT INTO class_members (account_id, room_code, nickname, nickname_key, joined_at) VALUES (?, ?, ?, ?, ?)', ['acc2', '654321', '小安', '小安', T]),
    ).rejects.toThrow();

    await db.query('DELETE FROM users WHERE id = ?', ['t1']);
    expect(await db.query('SELECT * FROM user_google_links')).toEqual([]);
    expect(await db.query('SELECT * FROM rooms')).toEqual([]);
    expect(await db.query('SELECT * FROM class_members')).toEqual([]);
    expect(await db.query('SELECT * FROM claim_codes')).toEqual([]);
    expect(await db.query('SELECT * FROM rewards')).toEqual([]);
    expect(await db.query('SELECT * FROM tokens')).toEqual([]);
  });
});
