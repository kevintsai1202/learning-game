/**
 * 家長的雲端角色（A2，docs/plans/accounts.md 第 6 節）：把裝置上的角色上傳成雲端角色、列出名下的角色、
 * 「在這台裝置玩」、刪除、讓孩子退出班級。大人權杖＋家長身分；不是自己名下的角色和不存在的一樣回 404。
 * 多班級（docs/plans/multi-class.md）：一個孩子可以在好幾個班級，孩子摘要列出所有班級與各班的暱稱；退出時指定哪一班。
 */
import type { Context, Hono } from 'hono';
import { asBool, inClause, parseJson, type Db, type Queryable } from './db';
import { ApiError, readBody } from './http';
import { newAccountId, tokenHash } from './auth';
import { emitGiftEvents, settlePendingGifts, type Events } from './gifts';
import { leaveClass } from './classes';
import {
  parentJoinClassRequest,
  parentLeaveClassRequest,
  uploadKidRequest,
  type ClaimAcceptResponse,
  type ClaimLookupResponse,
  type ClassInfo,
  type ClassLookupResponse,
  type KidSummary,
  type ParentJoinClassResponse,
  type ParentKidsResponse,
  type SessionResponse,
} from '../src/online/protocol';
import { parseProfile, type CurriculumChoice, type Profile } from '../src/store/save';
import type { AccountRow } from './app';

/** 家長讓孩子退出班級時，孩子裝置上顯示的原因 */
export const PARENT_LEFT_REASON = '已經退出班級，進度都還在';
/** 家長刪除角色時，孩子裝置上顯示的原因 */
export const KID_DELETED_REASON = '這個角色已經被家長刪除';
/** 雲端角色的名字最多幾個字（和本機建立角色相同） */
const NAME_MAX = 12;

/** 家長路由需要的東西（由 app.ts 傳進來） */
export interface ParentRouteDeps {
  db: Db;
  now: () => Date;
  /** 驗證大人權杖 */
  authenticateUser: (c: Context) => Promise<{ userId: string; hash: string }>;
  /** 發一張孩子權杖（家長來源）並組成回應（帶角色所有的班級） */
  session: (account: AccountRow) => Promise<SessionResponse>;
  onKick?: (accountId: string, reason: string) => void;
  /** 孩子離開了某一班（家長讓他退出）：即時中樞讓他重新上線並顯示原因 */
  onLeftClass?: (accountId: string, roomCode: string, reason: string) => void;
  onProfileChanged?: (accountId: string, rev: number, profile: Profile) => void;
  onGift?: (accountId: string) => void;
  /** 擋同一個 IP 的大量請求（查班級名稱用，避免一直猜代碼） */
  checkFlood: (c: Context) => void;
  /** 已有的雲端角色加入班級、不設密碼（和帶孩子權杖加入共用同一段邏輯，會通知即時中樞） */
  joinClass: (accountId: string, code: string, nickname: string) => Promise<{ row: AccountRow; room: { code: string; name: string } }>;
  /** 讀班級；找不到回 404 */
  loadRoom: (code: string) => Promise<{ code: string; name: string; join_open: boolean }>;
  /** 孩子換了家長（接手連結卡，L4）：即時中樞讓他重新上線，拿到新的兄弟姊妹好友 */
  onClassChanged?: (accountId: string) => void;
}

/** 去掉已經刪除的帳號再送出通知（被刪的角色沒有人可以收） */
export function emitExcept(deps: Pick<ParentRouteDeps, 'onProfileChanged' | 'onGift'>, events: Events, gone: Set<string>): void {
  emitGiftEvents(deps, { profiles: events.profiles.filter((p) => !gone.has(p.accountId)), gifts: events.gifts.filter((id) => !gone.has(id)) });
}

/** 將資料庫帳號列轉成帶有完整型別的 AccountRow（profile JSON 字串轉物件） */
function toAccountRow(r: Omit<AccountRow, 'profile'> & { profile: string | Profile }): AccountRow {
  return { ...r, profile: parseJson<Profile>(r.profile) };
}

/** 掛上家長的路由 */
export function registerParentRoutes(app: Hono, deps: ParentRouteDeps): void {
  const { db, now } = deps;

  /** 大人權杖＋家長身分；只有老師身分回 403 */
  const authenticateParent = async (c: Context): Promise<string> => {
    const { userId } = await deps.authenticateUser(c);
    const row = (await db.query<{ is_parent: boolean | number }>('SELECT is_parent FROM users WHERE id = ?', [userId]))[0];
    if (!row) throw new ApiError(401, 'unauthorized', '請重新登入');
    if (!asBool(row.is_parent)) throw new ApiError(403, 'not_parent', '這個帳號沒有家長身分，請先在帳號設定加上「家長」');
    return userId;
  };

  /** 讀自己名下的角色；別人的和不存在的一樣回 404 */
  const loadOwnKid = async (q: Queryable, id: string, parentId: string): Promise<AccountRow> => {
    const raw = (await q.query<AccountRow>('SELECT * FROM accounts WHERE id = ? AND parent_id = ?', [id, parentId]))[0];
    if (!raw) throw new ApiError(404, 'no_kid', '找不到這個孩子');
    return toAccountRow(raw);
  };

  /**
   * 家長名下的角色的摘要（家長帳號頁的孩子清單）：每個角色的所有班級與各班的暱稱（第一個班級在前面），
   * room 是第一個班級（給部署途中的舊版網頁）。where 篩選角色（一位家長的全部，或某一個）
   */
  const kidSummaries = async (where: string, params: unknown[]): Promise<KidSummary[]> => {
    const rawRows = await db.query<AccountRow>(`SELECT a.* FROM accounts a WHERE ${where} ORDER BY a.created_at, a.id`, params);
    if (!rawRows.length) return [];
    const rows = rawRows.map(toAccountRow);
    const inc = inClause(rows.map((a) => a.id));
    const members = await db.query<{ account_id: string; room_code: string; nickname: string; name: string; curriculum: string | CurriculumChoice | null; content_rev: number }>(
      `SELECT m.account_id, m.room_code, m.nickname, r.name, r.curriculum, r.content_rev FROM class_members m JOIN rooms r ON r.code = m.room_code
       WHERE m.account_id IN (${inc.sql}) ORDER BY m.joined_at, m.room_code`,
      inc.params,
    );
    return rows.map((a) => {
      const rooms: ClassInfo[] = members
        .filter((m) => m.account_id === a.id)
        .map((m) => ({
          code: m.room_code,
          name: m.name,
          curriculum: m.curriculum ? parseJson<CurriculumChoice>(m.curriculum) : null,
          contentRev: m.content_rev ?? 0,
          nickname: m.nickname,
        }));
      const first = rooms[0];
      return {
        id: a.id,
        profileId: a.profile.id,
        name: a.profile.name,
        avatar: a.profile.avatar,
        room: first ? { code: first.code, name: first.name, curriculum: first.curriculum, contentRev: first.contentRev } : null,
        rooms,
        coins: a.profile.coins,
        stars: Object.values(a.profile.bestStars).reduce((s, v) => s + v, 0),
        lastSeen: new Date(a.last_seen).toISOString(),
      };
    });
  };

  app.get('/api/parent/kids', async (c) => {
    const parent = await authenticateParent(c);
    return c.json<ParentKidsResponse>({ kids: await kidSummaries('a.parent_id = ?', [parent]) });
  });

  // ---------- 掃 QR code 加入班級（docs/plans/class-join.md） ----------

  /** 查班級名稱與是否開放加入（加入連結打開時顯示）：任何大人帳號都可以查（只有老師身分時畫面提示勾選家長）；擋大量請求 */
  app.get('/api/parent/classes/:code', async (c) => {
    deps.checkFlood(c);
    await deps.authenticateUser(c);
    const room = await deps.loadRoom(c.req.param('code'));
    return c.json<ClassLookupResponse>({ room: { code: room.code, name: room.name }, joinOpen: room.join_open });
  });

  /**
   * 家長讓名下的雲端角色加入班級：不用密碼（孩子要用班級代碼登入時老師再設）。
   * 多班級：在別班也可以再加入（已經是這一班的成員、超過上限由 joinClass 回 409）
   */
  app.post('/api/parent/kids/:id/class', async (c) => {
    const parent = await authenticateParent(c);
    const kid = await loadOwnKid(db, c.req.param('id'), parent);
    const body = await readBody(c, parentJoinClassRequest);
    await deps.joinClass(kid.id, body.code, body.nickname);
    return c.json<ParentJoinClassResponse>({ kid: (await kidSummaries('a.id = ?', [kid.id]))[0] });
  });

  // ---------- 家長連結卡（L4，docs/plans/login-ux-review.md 第 7.3 節方案 A） ----------

  /** 連結代碼的一列（加上孩子這一班的暱稱、外觀、班級名稱與目前的家長） */
  interface ClaimRow {
    code_hash: string;
    account_id: string;
    room_code: string;
    expires_at: Date | string;
    used_at: Date | string | null;
    nickname: string;
    profile: Profile;
    room_name: string;
    parent_id: string | null;
  }

  /** 讀連結代碼並檢查能不能用：不存在 404、用過 410、過期 410、孩子已經有家長 409 */
  const loadClaim = async (q: Queryable, code: string): Promise<ClaimRow> => {
    const raw = (
      await q.query<Omit<ClaimRow, 'profile'> & { profile: string | Profile }>(
        `SELECT c.code_hash, c.account_id, c.room_code, c.expires_at, c.used_at, m.nickname, a.profile, r.name AS room_name, a.parent_id
         FROM claim_codes c JOIN accounts a ON a.id = c.account_id JOIN rooms r ON r.code = c.room_code
         LEFT JOIN class_members m ON m.account_id = c.account_id AND m.room_code = c.room_code
         WHERE c.code_hash = ?`,
        [tokenHash(code)],
      )
    )[0];
    if (!raw) throw new ApiError(404, 'claim_not_found', '找不到這張連結卡，請老師重新產生');
    const row: ClaimRow = { ...raw, profile: parseJson<Profile>(raw.profile) };
    if (row.used_at) throw new ApiError(410, 'claim_used', '這張連結卡已經用過了');
    if (new Date(row.expires_at).getTime() <= now().getTime()) throw new ApiError(410, 'claim_expired', '這張連結卡過期了，請老師重新產生');
    if (row.parent_id !== null) throw new ApiError(409, 'has_parent', '這個孩子已經有家長帳號了');
    return row;
  };

  /** 查連結（顯示要接手的孩子讓家長核對）：任何大人帳號（只有老師身分時畫面提示加上家長）；擋大量請求；不回帳號 id */
  app.get('/api/parent/claims/:code', async (c) => {
    deps.checkFlood(c);
    await deps.authenticateUser(c);
    const row = await loadClaim(db, c.req.param('code'));
    return c.json<ClaimLookupResponse>({
      kid: { nickname: row.nickname ?? row.profile.name, avatar: row.profile.avatar },
      room: { code: row.room_code, name: row.room_name },
      expiresAt: new Date(row.expires_at).toISOString(),
    });
  });

  /**
   * 接手：孩子連到這位家長（parent_id 填上），進度、班級、平板上的權杖都不動；連結用掉。
   * 改以原子條件更新搶占連結卡與 parent_id，兩位家長同時接手只有一位成功
   */
  app.post('/api/parent/claims/:code', async (c) => {
    deps.checkFlood(c);
    const parent = await authenticateParent(c);
    const t = now().toISOString();
    const kidId = await db.transaction(async (tx) => {
      const claim = await loadClaim(tx, c.req.param('code'));
      // 原子搶占這張連結卡（未用過且未過期才成功）
      const claimed = await tx.query<{ account_id: string }>(
        'UPDATE claim_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING account_id',
        [t, claim.code_hash, t],
      );
      if (!claimed.length) throw new ApiError(410, 'claim_used', '這張連結卡已經用過了');
      // 原子設定 parent_id（尚未被其他家長接手才成功）
      const updated = await tx.query<{ id: string }>(
        'UPDATE accounts SET parent_id = ? WHERE id = ? AND parent_id IS NULL RETURNING id',
        [parent, claim.account_id],
      );
      if (!updated.length) throw new ApiError(409, 'has_parent', '這個孩子已經有家長帳號了');
      return claim.account_id;
    });
    deps.onClassChanged?.(kidId);
    return c.json<ClaimAcceptResponse>({ kid: (await kidSummaries('a.id = ?', [kidId]))[0] });
  });

  app.post('/api/parent/kids', async (c) => {
    const parent = await authenticateParent(c);
    const body = await readBody(c, uploadKidRequest);
    const parsed = parseProfile(body.profile);
    if (!parsed) throw new ApiError(400, 'bad_profile', '角色資料格式不符');
    // 本機的雲端標記不存到伺服器
    const { cloud: _local, ...profile } = parsed;
    const name = [...profile.name.trim()].slice(0, NAME_MAX).join('') || '孩子';
    const t = now().toISOString();
    const row = await db.transaction(async (tx) => {
      const me = await tx.query('SELECT id FROM users WHERE id = ?', [parent]);
      if (!me.length) throw new ApiError(401, 'unauthorized', '請重新登入');
      // 同一個本機角色（同一個角色 id）只能上傳一次
      const dup = await tx.query("SELECT 1 FROM accounts WHERE parent_id = ? AND json_extract(profile, '$.id') = ?", [parent, profile.id]);
      if (dup.length) throw new ApiError(409, 'already_uploaded', '這個角色已經存到雲端了');
      const rows = await tx.query<AccountRow>(
        `INSERT INTO accounts (id, room_code, parent_id, nickname, nickname_key, pin_hash, profile, rev, created_at, last_seen)
         VALUES (?, NULL, ?, ?, ?, NULL, ?, 1, ?, ?) RETURNING *`,
        [newAccountId(), parent, name, name.toLowerCase(), JSON.stringify({ ...profile, name }), t, t],
      );
      return toAccountRow(rows[0]);
    });
    return c.json(await deps.session(row));
  });

  app.post('/api/parent/kids/:id/device', async (c) => {
    const parent = await authenticateParent(c);
    const kid = await loadOwnKid(db, c.req.param('id'), parent);
    return c.json(await deps.session(kid));
  });

  app.delete('/api/parent/kids/:id', async (c) => {
    const parent = await authenticateParent(c);
    const events: Events = { profiles: [], gifts: [] };
    const kidId = await db.transaction(async (tx) => {
      const kid = await loadOwnKid(tx, c.req.param('id'), parent);
      // 先和所有班級結清禮物（兩個方向），再刪；沒有班級時沒有待收的禮物，結清不做事
      await settlePendingGifts(tx, [kid.id], now(), events, { includeOutgoing: true });
      await tx.query('DELETE FROM accounts WHERE id = ?', [kid.id]);
      return kid.id;
    });
    emitExcept(deps, events, new Set([kidId]));
    deps.onKick?.(kidId, KID_DELETED_REASON);
    return c.json({ ok: true });
  });

  /**
   * 讓孩子退出某一班（多班級：body.code 指定哪一班；舊版網頁不給，只有一個班級時退出那一班，好幾個班級回 400 which_class）。
   * 只結清那一班的禮物（兩個方向）、只撤銷那一班發的 class 權杖；其他班級與家長裝置照常
   */
  app.post('/api/parent/kids/:id/leave-class', async (c) => {
    const parent = await authenticateParent(c);
    const body = await readBody(c, parentLeaveClassRequest);
    const events: Events = { profiles: [], gifts: [] };
    const left = await db.transaction(async (tx) => {
      const kid = await loadOwnKid(tx, c.req.param('id'), parent);
      const mine = (await tx.query<{ room_code: string }>('SELECT room_code FROM class_members WHERE account_id = ? ORDER BY joined_at, room_code', [kid.id])).map((m) => m.room_code);
      if (body.code === undefined && mine.length > 1) throw new ApiError(400, 'which_class', '這個孩子在好幾個班級，請選要退出哪一班');
      const code = body.code ?? mine[0];
      if (!code || !mine.includes(code)) return null;
      await settlePendingGifts(tx, [kid.id], now(), events, { includeOutgoing: true, roomCode: code });
      await leaveClass(tx, kid.id, code);
      return { kidId: kid.id, code };
    });
    if (!left) throw new ApiError(409, 'not_in_class', '這個孩子沒有在這個班級');
    emitGiftEvents(deps, events);
    deps.onLeftClass?.(left.kidId, left.code, PARENT_LEFT_REASON);
    return c.json({ ok: true });
  });
}
