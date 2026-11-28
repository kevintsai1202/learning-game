/**
 * 送禮物（P3）的路由、過期掃描與移出成員時的退款。規格見 docs/plans/online.md 第 7 節。
 * 多班級（docs/plans/multi-class.md）：禮物記在某一班（gifts.room_code），送禮人與收禮人的暱稱是那一班的；
 * 收禮清單涵蓋所有目前的班級；退出或被移出某一班只結清那一班的禮物。
 *
 * SQLite / D1 併發設計：
 * - 送禮、收下、退款一律先以原子條件更新搶占禮物狀態或以 `rev` 樂觀鎖更新帳號金幣，避免重複扣款或超扣成負數。
 */
import type { Context, Hono } from 'hono';
import { asBool, inClause, isUniqueViolation, parseJson, type Db, type Queryable } from './db';
import { ApiError, readBody, type Identity } from './http';
import { ackGiftNoticesRequest, sendGiftRequest, type AcceptGiftResponse, type ClassmatesResponse, type GiftNotice, type GiftsResponse, type SendGiftResponse } from '../src/online/protocol';
import { GIFT_DAILY_LIMIT, GIFT_EXPIRE_DAYS, canReceive, findSticker, giftPrice, receiveGift } from '../src/store/gifts';
import { equippedOf } from '../src/store/catalog';
import { dateKey, type Profile } from '../src/store/save';
import { leaveClass } from './classes';

/** 資料表 gifts 的一列 */
interface GiftRow {
  id: string;
  room_code: string;
  from_id: string | null;
  to_id: string | null;
  from_nickname: string;
  to_nickname: string;
  item_id: string;
  price: number;
  status: 'pending' | 'accepted' | 'declined' | 'expired' | 'returned' | 'cancelled';
  sender_seen: boolean | number;
  created_at: Date | string;
  resolved_at: Date | string | null;
}

/** 帳號（禮物相關的欄位） */
interface AccountLite {
  id: string;
  profile: Profile;
  rev: number;
}

/** 存檔改了：交易結束後要通知那位孩子的裝置同步 */
interface ProfileEvent {
  accountId: string;
  rev: number;
  profile: Profile;
}

/** 交易結束後要送出的通知：存檔有變的人、禮物狀態有變的人 */
export interface Events {
  profiles: ProfileEvent[];
  gifts: string[];
}

/** 送禮路由需要的外部功能 */
export interface GiftDeps {
  db: Db;
  now: () => Date;
  /** 驗證孩子的權杖（app.ts 提供） */
  authenticate: (c: Context, kind: 'kid') => Promise<Identity>;
  isOnline: (accountId: string) => boolean | Promise<boolean>;
  /** 某位孩子的存檔在伺服器端改了（送禮扣款、收下、退款） */
  onProfileChanged?: (accountId: string, rev: number, profile: Profile) => void;
  /** 某位孩子的禮物狀態有變（收到新禮物，或送出的禮物有結果） */
  onGift?: (accountId: string) => void;
}

/** 樂觀鎖更新存檔的最大重試次數 */
const MAX_REV_RETRIES = 5;

/** 交易結束後送出通知 */
function emit(deps: Pick<GiftDeps, 'onProfileChanged' | 'onGift'>, events: Events): void {
  for (const e of events.profiles) deps.onProfileChanged?.(e.accountId, e.rev, e.profile);
  for (const id of new Set(events.gifts)) deps.onGift?.(id);
}

/** 今天（台灣時間 UTC+8）0 點；避免 Cloudflare Workers 的 UTC 時區算錯每日送禮上限 */
function startOfDay(now: Date): Date {
  const day = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return new Date(`${day}T00:00:00+08:00`);
}

/** 多久以前送出的禮物算過期 */
function expireCutoff(now: Date): Date {
  return new Date(now.getTime() - GIFT_EXPIRE_DAYS * 24 * 3600 * 1000);
}

/** 讀取單一帳號精簡欄位 */
async function loadAccountLite(q: Queryable, id: string): Promise<AccountLite | null> {
  const row = (await q.query<{ id: string; profile: string | Profile; rev: number }>('SELECT id, profile, rev FROM accounts WHERE id = ?', [id]))[0];
  return row ? { id: row.id, profile: parseJson<Profile>(row.profile), rev: row.rev } : null;
}

/**
 * 以 rev 樂觀鎖更新帳號存檔，避免覆蓋同時發生的同步或領獎。
 * transform 回傳新的存檔（或 null 表示不寫入並中止）。
 */
async function updateAccountOptimistic(
  q: Queryable,
  id: string,
  now: Date,
  transform: (cur: AccountLite) => Profile | null,
): Promise<ProfileEvent | null> {
  for (let attempt = 0; attempt < MAX_REV_RETRIES; attempt++) {
    const cur = await loadAccountLite(q, id);
    if (!cur) return null;
    const next = transform(cur);
    if (!next) return null;
    const rows = await q.query<{ rev: number }>(
      'UPDATE accounts SET profile = ?, rev = rev + 1, last_seen = ? WHERE id = ? AND rev = ? RETURNING rev',
      [JSON.stringify(next), now.toISOString(), id, cur.rev],
    );
    if (rows.length) return { accountId: id, rev: rows[0].rev, profile: next };
  }
  throw new Error('帳號存檔衝突重試次數過多');
}

/**
 * 結束一份待收下的禮物並退款給送禮人（不用了、過期、已經有了、收禮人被移出）。
 * 呼叫前禮物狀態須已原子更新為非 pending；送禮人已被刪除時不退款。
 */
async function refundSender(tx: Queryable, gift: GiftRow, now: Date, events: Events): Promise<void> {
  if (!gift.from_id) return;
  const saved = await updateAccountOptimistic(tx, gift.from_id, now, (cur) => ({
    ...cur.profile,
    coins: cur.profile.coins + gift.price,
  }));
  if (!saved) return;
  events.profiles.push(saved);
  events.gifts.push(gift.from_id);
}

/** 掛上送禮相關的路由 */
export function registerGiftRoutes(app: Hono, deps: GiftDeps): void {
  const { db, now } = deps;

  /**
   * 同學（不含自己），選送禮對象用；線上的排前面。
   * ?room=班級代碼：只列那一班的同學、用那一班的暱稱（多班級：現在所在的班級島）；不是自己的班級回 403。
   * 沒帶（舊版網頁）：所有班級的同學，暱稱用最早建立的共同班級的
   */
  app.get('/api/classmates', async (c) => {
    const who = await deps.authenticate(c, 'kid');
    const room = c.req.query('room');
    if (room !== undefined && !who.rooms.includes(room)) throw new ApiError(403, 'not_member', '不是這個班級的成員');
    const targetRooms = room !== undefined ? [room] : who.rooms;
    const inc = inClause(targetRooms);
    const rows = await db.query<{ id: string; nickname: string; profile: string | Profile; room_code: string }>(
      `SELECT a.id, m.nickname, a.profile, m.room_code FROM class_members m JOIN accounts a ON a.id = m.account_id JOIN rooms r ON r.code = m.room_code
       WHERE m.room_code IN (${inc.sql}) AND a.id <> ? ORDER BY r.created_at, r.code, m.joined_at, m.nickname`,
      [...inc.params, who.accountId],
    );
    // 同一位同學在好幾個共同班級：留最早建立的那一班（查詢已經照班級建立的順序排）
    const seen = new Set<string>();
    const unique = rows.filter((a) => !seen.has(a.id) && seen.add(a.id));
    const onlineFlags = await Promise.all(unique.map((a) => deps.isOnline(a.id)));
    const classmates = unique.map((a, idx) => {
      const profile = parseJson<Profile>(a.profile);
      return {
        id: a.id,
        nickname: a.nickname,
        avatar: equippedOf(profile),
        online: onlineFlags[idx],
        owned: profile.inventory.filter((id) => giftPrice(id) !== null),
      };
    });
    // 穩定排序：線上的在前，其餘照加入順序
    classmates.sort((x, y) => Number(y.online) - Number(x.online));
    return c.json<ClassmatesResponse>({ classmates });
  });

  /** 待收下的禮物、送出的禮物還沒看過的結果、今天送了幾份（只算目前所在的班級：退出前殘留的見 settlePendingGifts） */
  app.get('/api/gifts', async (c) => {
    const who = await deps.authenticate(c, 'kid');
    const t = now();
    const inc = inClause(who.rooms);
    const incoming = await db.query<GiftRow>(
      `SELECT * FROM gifts WHERE to_id = ? AND room_code IN (${inc.sql}) AND status = 'pending' AND created_at > ? ORDER BY created_at`,
      [who.accountId, ...inc.params, expireCutoff(t).toISOString()],
    );
    const done = await db.query<GiftRow>(
      `SELECT * FROM gifts WHERE from_id = ? AND room_code IN (${inc.sql}) AND status <> 'pending' AND sender_seen = 0 ORDER BY resolved_at, id`,
      [who.accountId, ...inc.params],
    );
    const notices: GiftNotice[] = done.map((g) => (g.status === 'accepted' ? { id: g.id, kind: 'accepted', to: g.to_nickname, itemId: g.item_id } : { id: g.id, kind: 'refunded', price: g.price }));
    const sent = await db.query<{ n: number }>('SELECT count(*) AS n FROM gifts WHERE from_id = ? AND created_at >= ?', [who.accountId, startOfDay(t).toISOString()]);
    return c.json<GiftsResponse>({
      incoming: incoming.map((g) => ({ id: g.id, from: g.from_nickname, itemId: g.item_id, createdAt: new Date(g.created_at).toISOString() })),
      notices,
      sentToday: Number(sent[0].n),
      dailyLimit: GIFT_DAILY_LIMIT,
    });
  });

  /**
   * 送禮物：先以樂觀鎖扣送禮人的金幣，再寫入禮物。
   * 禮物記在哪一班（多班級）：有給 room 就是那一班（兩人都要是成員，否則 404；那一班關了送禮 403）；
   * 沒給（舊版網頁）是兩人共同班級裡最早建立、開放送禮的那一班（沒有共同班級 404，都關了 403）
   */
  app.post('/api/gifts', async (c) => {
    const who = await deps.authenticate(c, 'kid');
    const body = await readBody(c, sendGiftRequest);
    const me = who.accountId!;
    if (body.to === me) throw new ApiError(400, 'gift_self', '不能送給自己');
    const t = now();
    const result = await db.transaction(async (tx) => {
      for (let attempt = 0; attempt < MAX_REV_RETRIES; attempt++) {
        const sender = await loadAccountLite(tx, me);
        if (!sender) throw new ApiError(401, 'unauthorized', '請重新登入');
        // 同一個 id 重送（送出後沒收到回應）：回傳原本那份，不再扣錢
        const existing = (await tx.query<GiftRow>('SELECT * FROM gifts WHERE id = ?', [body.id]))[0];
        if (existing) {
          if (existing.from_id !== me) throw new ApiError(409, 'gift_id_taken', '請再送一次');
          return { created: false, gift: existing, profile: sender.profile, rev: sender.rev };
        }
        const recipient = await loadAccountLite(tx, body.to);
        if (!recipient) throw new ApiError(404, 'no_classmate', '找不到這位同學');
        // 兩人的共同班級，最早建立的在前面
        const shared = await tx.query<{ code: string; gifts_open: boolean | number; sender_nickname: string; recipient_nickname: string }>(
          `SELECT r.code, r.gifts_open, ms.nickname AS sender_nickname, mr.nickname AS recipient_nickname
           FROM class_members ms JOIN class_members mr ON mr.room_code = ms.room_code AND mr.account_id = ?
           JOIN rooms r ON r.code = ms.room_code
           WHERE ms.account_id = ? ORDER BY r.created_at, r.code`,
          [recipient.id, me],
        );
        const candidates = body.room !== undefined ? shared.filter((s) => s.code === body.room) : shared;
        if (!candidates.length) throw new ApiError(404, 'no_classmate', '找不到這位同學');
        const room = candidates.find((s) => asBool(s.gifts_open));
        if (!room) throw new ApiError(403, 'gifts_closed', '老師把送禮關起來了');
        const price = giftPrice(body.itemId);
        if (price === null) throw new ApiError(400, 'not_giftable', '這個不能當禮物送');
        if (!canReceive(recipient.profile, body.itemId)) throw new ApiError(409, 'already_owned', `${room.recipient_nickname}已經有了`);
        if (!findSticker(body.itemId)) {
          const pending = await tx.query("SELECT 1 FROM gifts WHERE to_id = ? AND item_id = ? AND status = 'pending'", [recipient.id, body.itemId]);
          if (pending.length) throw new ApiError(409, 'already_pending', `${room.recipient_nickname}還有一份一樣的禮物沒收下`);
        }
        const sent = await tx.query<{ n: number }>('SELECT count(*) AS n FROM gifts WHERE from_id = ? AND created_at >= ?', [me, startOfDay(t).toISOString()]);
        if (Number(sent[0].n) >= GIFT_DAILY_LIMIT) throw new ApiError(429, 'gift_limit', `今天已經送 ${GIFT_DAILY_LIMIT} 份禮物了，明天再送吧`);
        if (sender.profile.coins < price) throw new ApiError(409, 'not_enough', '金幣不夠');

        const nextProfile: Profile = { ...sender.profile, coins: sender.profile.coins - price };
        // 先以 rev 樂觀鎖扣款，成功後才寫禮物；若並發修改則重試
        const debited = await tx.query<{ rev: number }>(
          'UPDATE accounts SET profile = ?, rev = rev + 1, last_seen = ? WHERE id = ? AND rev = ? RETURNING rev',
          [JSON.stringify(nextProfile), t.toISOString(), me, sender.rev],
        );
        if (!debited.length) continue;

        try {
          const gift = (
            await tx.query<GiftRow>(
              `INSERT INTO gifts (id, room_code, from_id, to_id, from_nickname, to_nickname, item_id, price, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING *`,
              [body.id, room.code, me, recipient.id, room.sender_nickname, room.recipient_nickname, body.itemId, price, t.toISOString()],
            )
          )[0];
          return { created: true, gift, profile: nextProfile, rev: debited[0].rev };
        } catch (err) {
          // 寫禮物失敗時退回剛剛扣的金幣，並處理重複 id
          await updateAccountOptimistic(tx, me, t, (cur) => ({ ...cur.profile, coins: cur.profile.coins + price }));
          if (isUniqueViolation(err)) {
            const dup = (await tx.query<GiftRow>('SELECT * FROM gifts WHERE id = ?', [body.id]))[0];
            if (dup && dup.from_id === me) {
              const latest = await loadAccountLite(tx, me);
              return { created: false, gift: dup, profile: latest?.profile ?? sender.profile, rev: latest?.rev ?? sender.rev };
            }
            throw new ApiError(409, 'gift_id_taken', '請再送一次');
          }
          throw err;
        }
      }
      throw new ApiError(409, 'conflict', '送禮太頻繁，請再試一次');
    });
    if (result.created) emit(deps, { profiles: [{ accountId: me, rev: result.rev, profile: result.profile }], gifts: result.gift.to_id ? [result.gift.to_id] : [] });
    const g = result.gift;
    return c.json<SendGiftResponse>({ gift: { id: g.id, to: g.to_nickname, itemId: g.item_id, price: g.price }, profile: result.profile, rev: result.rev });
  });

  /** 讀一份送給我、在目前所在班級的禮物；不存在回 404，已經處理過回 409 */
  const loadMyPendingGift = async (tx: Queryable, giftId: string, me: string, rooms: string[]): Promise<GiftRow> => {
    const inc = inClause(rooms);
    const gift = (await tx.query<GiftRow>(`SELECT * FROM gifts WHERE id = ? AND to_id = ? AND room_code IN (${inc.sql})`, [giftId, me, ...inc.params]))[0];
    if (!gift) throw new ApiError(404, 'no_gift', '找不到這份禮物');
    if (gift.status !== 'pending') throw new ApiError(409, 'gift_done', '這份禮物已經處理過了');
    return gift;
  };

  /** 原子搶占待處理的禮物狀態；被其他請求搶先處理時回 409 */
  const claimPendingGift = async (tx: Queryable, giftId: string, me: string, status: GiftRow['status'], t: Date): Promise<GiftRow> => {
    const rows = await tx.query<GiftRow>(
      "UPDATE gifts SET status = ?, resolved_at = ? WHERE id = ? AND to_id = ? AND status = 'pending' RETURNING *",
      [status, t.toISOString(), giftId, me],
    );
    if (!rows.length) throw new ApiError(409, 'gift_done', '這份禮物已經處理過了');
    return rows[0];
  };

  /** 收下：貼紙加一或外觀放進收藏；已經有了就自動退回；放太久就當作過期 */
  app.post('/api/gifts/:id/accept', async (c) => {
    const who = await deps.authenticate(c, 'kid');
    const me = who.accountId!;
    const t = now();
    const events: Events = { profiles: [], gifts: [] };
    const result = await db.transaction(async (tx) => {
      const gift = await loadMyPendingGift(tx, c.req.param('id'), me, who.rooms);
      if (new Date(gift.created_at).getTime() <= expireCutoff(t).getTime()) {
        const claimed = await claimPendingGift(tx, gift.id, me, 'expired', t);
        await refundSender(tx, claimed, t, events);
        return { kind: 'expired' as const };
      }
      const mine = await loadAccountLite(tx, me);
      if (!mine) throw new ApiError(401, 'unauthorized', '請重新登入');
      if (!canReceive(mine.profile, gift.item_id)) {
        const claimed = await claimPendingGift(tx, gift.id, me, 'returned', t);
        await refundSender(tx, claimed, t, events);
        return { kind: 'returned' as const, profile: mine.profile, rev: mine.rev };
      }
      const claimed = await claimPendingGift(tx, gift.id, me, 'accepted', t);
      const saved = await updateAccountOptimistic(tx, me, t, (cur) => receiveGift(cur.profile, { itemId: claimed.item_id, from: claimed.from_nickname }, dateKey(t)));
      if (!saved) throw new ApiError(401, 'unauthorized', '請重新登入');
      events.profiles.push(saved);
      if (claimed.from_id) events.gifts.push(claimed.from_id);
      return { kind: 'accepted' as const, profile: saved.profile, rev: saved.rev };
    });
    emit(deps, events);
    if (result.kind === 'expired') throw new ApiError(409, 'gift_expired', '這份禮物放太久了，已經退回給朋友');
    return c.json<AcceptGiftResponse>({ status: result.kind, profile: result.profile, rev: result.rev });
  });

  /** 不用了：金幣退回送禮人 */
  app.post('/api/gifts/:id/decline', async (c) => {
    const who = await deps.authenticate(c, 'kid');
    const me = who.accountId!;
    const t = now();
    const events: Events = { profiles: [], gifts: [] };
    await db.transaction(async (tx) => {
      const gift = await loadMyPendingGift(tx, c.req.param('id'), me, who.rooms);
      const expired = new Date(gift.created_at).getTime() <= expireCutoff(t).getTime();
      const claimed = await claimPendingGift(tx, gift.id, me, expired ? 'expired' : 'declined', t);
      await refundSender(tx, claimed, t, events);
    });
    emit(deps, events);
    return c.json({ ok: true });
  });

  /** 送禮結果看過了 */
  app.post('/api/gifts/notices/ack', async (c) => {
    const who = await deps.authenticate(c, 'kid');
    const body = await readBody(c, ackGiftNoticesRequest);
    if (body.ids.length) {
      const inc = inClause(body.ids);
      await db.query(`UPDATE gifts SET sender_seen = 1 WHERE from_id = ? AND id IN (${inc.sql}) AND status <> 'pending'`, [
        who.accountId,
        ...inc.params,
      ]);
    }
    return c.json({ ok: true });
  });
}

/**
 * 過期掃描：7 天前送出、還沒收下的禮物退款給送禮人（伺服器啟動時與定期排程執行）。
 * 每份禮物各自原子搶占後退款，一份出錯不影響其他份。回傳處理了幾份。
 */
export async function expireGifts(deps: Pick<GiftDeps, 'db' | 'onProfileChanged' | 'onGift'> & { now?: () => Date }): Promise<number> {
  const t = (deps.now ?? (() => new Date()))();
  const due = await deps.db.query<{ id: string }>("SELECT id FROM gifts WHERE status = 'pending' AND created_at <= ? ORDER BY created_at", [
    expireCutoff(t).toISOString(),
  ]);
  let count = 0;
  for (const { id } of due) {
    const events: Events = { profiles: [], gifts: [] };
    const done = await deps.db.transaction(async (tx) => {
      const claimed = (await tx.query<GiftRow>("UPDATE gifts SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING *", [t.toISOString(), id]))[0];
      if (!claimed) return false;
      await refundSender(tx, claimed, t, events);
      return true;
    });
    if (done) count += 1;
    emit(deps, events);
  }
  return count;
}

/**
 * 結清幾個帳號和班上的未完成禮物（退出班級、刪除角色、刪除家長帳號用；只在交易裡呼叫）。
 * - 別人送他們、還沒收的：退給送禮人（和送禮人收到「退回」通知）。
 * - includeOutgoing 時，他們送出、對方還沒收的也退給他們自己，並標成看過了：退出班級後沒有畫面能顯示這則退款通知。
 * - roomCode 時只結清那一班的禮物（多班級：退出或被移出其中一班，其他班的禮物照常）；沒給是全部（刪除角色、帳號）。
 */
export async function settlePendingGifts(tx: Queryable, accountIds: string[], now: Date, events: Events, opts: { includeOutgoing: boolean; roomCode?: string }): Promise<void> {
  if (!accountIds.length) return;
  const ids = new Set(accountIds);
  const inc = inClause([...ids]);
  const related =
    opts.roomCode === undefined
      ? await tx.query<GiftRow>(`SELECT * FROM gifts WHERE (to_id IN (${inc.sql}) OR from_id IN (${inc.sql})) AND status = 'pending' ORDER BY id`, [
          ...inc.params,
          ...inc.params,
        ])
      : await tx.query<GiftRow>(
          `SELECT * FROM gifts WHERE (to_id IN (${inc.sql}) OR from_id IN (${inc.sql})) AND room_code = ? AND status = 'pending' ORDER BY id`,
          [...inc.params, ...inc.params, opts.roomCode],
        );
  const incoming = related.filter((g) => g.to_id !== null && ids.has(g.to_id));
  const outgoing = opts.includeOutgoing ? related.filter((g) => g.from_id !== null && ids.has(g.from_id) && !incoming.includes(g)) : [];
  for (const gift of [...incoming, ...outgoing]) {
    const claimed = (
      await tx.query<GiftRow>("UPDATE gifts SET status = 'cancelled', resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING *", [
        now.toISOString(),
        gift.id,
      ])
    )[0];
    if (claimed) await refundSender(tx, claimed, now, events);
  }
  if (outgoing.length) {
    const oInc = inClause(outgoing.map((g) => g.id));
    await tx.query(`UPDATE gifts SET sender_seen = 1 WHERE id IN (${oInc.sql})`, oInc.params);
  }
}

/** 交易裡發現已經不是這個班的成員：丟出它撤銷整個交易（removeMemberWithRefunds 接住後回傳 null） */
class NotMemberAnymore extends Error {}

/**
 * 老師移出成員（只移出自己這一班；多班級）：在交易裡結清禮物，再決定——
 * 有家長帳號、或還在其他班級的：離開這一班（只結清這一班的禮物，兩個方向；只撤銷這一班發的 class 權杖），進度留著；
 * 沒有家長、也沒有其他班級的純班級角色：照舊刪除（只退別人送他的）。
 * 不是這個班的成員回傳 null。
 */
export async function removeMemberWithRefunds(db: Db, accountId: string, roomCode: string, now: Date): Promise<{ events: Events; left: boolean } | null> {
  const events: Events = { profiles: [], gifts: [] };
  let result: 'left' | 'deleted' | null;
  try {
    result = await db.transaction(async (tx) => {
      const member = (
        await tx.query<{ id: string; parent_id: string | null; others: number }>(
          `SELECT a.id, a.parent_id, (SELECT count(*) FROM class_members o WHERE o.account_id = a.id AND o.room_code <> ?) AS others
           FROM class_members m JOIN accounts a ON a.id = m.account_id WHERE m.account_id = ? AND m.room_code = ?`,
          [roomCode, accountId, roomCode],
        )
      )[0];
      if (!member) return null;
      const remove = !member.parent_id && Number(member.others) === 0;
      await settlePendingGifts(tx, [accountId], now, events, remove ? { includeOutgoing: false } : { includeOutgoing: true, roomCode });
      const still = await tx.query('SELECT 1 FROM class_members WHERE account_id = ? AND room_code = ?', [accountId, roomCode]);
      if (!still.length) throw new NotMemberAnymore();
      if (!remove) {
        await leaveClass(tx, accountId, roomCode);
        return 'left' as const;
      }
      await tx.query('DELETE FROM accounts WHERE id = ?', [accountId]);
      return 'deleted' as const;
    });
  } catch (err) {
    if (err instanceof NotMemberAnymore) return null;
    throw err;
  }
  return result ? { events, left: result === 'left' } : null;
}

/** 送出移出成員後的通知（app.ts 用） */
export function emitGiftEvents(deps: Pick<GiftDeps, 'onProfileChanged' | 'onGift'>, events: Events): void {
  emit(deps, events);
}
