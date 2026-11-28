/**
 * WebSocket 連線驗證共用邏輯（Node ws.ts 與 Cloudflare Durable Object hubDO.ts 共用）：
 * 驗證第一則 hello 的權杖，並從資料庫讀出孩子或老師進島所需資料。
 */
import { inClause, parseJson, type Db } from './db';
import type { JoinInfo, TeacherJoin } from './hub';
import { lookupToken } from './tokens';
import { flagsOf, membershipsOf, sharedClassNames, sharedMembershipsOf } from './classes';
import type { IslandKind } from '../src/online/realtime';
import { equippedOf } from '../src/store/catalog';
import type { Profile } from '../src/store/save';

/**
 * 用權杖查出孩子上線需要的資料；不是有效的孩子權杖回傳 'bad'。
 * 沒有班級的孩子（家長名下）也能上線，進自己的島。
 */
export async function joinInfoOf(db: Db, now: Date, token: string, island: IslandKind | undefined, room: string | undefined): Promise<JoinInfo | 'bad'> {
  const who = await lookupToken(db, token, now);
  if (!who || who.kind !== 'kid') return 'bad';
  const row = (await db.query<{ id: string; profile: string | Profile; parent_id: string | null }>('SELECT id, profile, parent_id FROM accounts WHERE id = ?', [who.accountId]))[0];
  if (!row) return 'bad';
  const myProfile = parseJson<Profile>(row.profile);
  const classes = (await membershipsOf(db, row.id)).map((m) => ({ code: m.room_code, name: m.name, nickname: m.nickname, flags: flagsOf(m) }));
  const names = sharedClassNames(await sharedMembershipsOf(db, row.id));
  const siblings = row.parent_id
    ? (await db.query<{ id: string }>('SELECT id FROM accounts WHERE parent_id = ? AND id <> ?', [row.parent_id, row.id])).map((r) => r.id)
    : [];
  const ids = [...new Set([...names.keys(), ...siblings])];
  let friends: { id: string; profile: string | Profile }[] = [];
  if (ids.length) {
    const inc = inClause(ids);
    friends = await db.query<{ id: string; profile: string | Profile }>(`SELECT id, profile FROM accounts WHERE id IN (${inc.sql}) ORDER BY created_at, id`, inc.params);
  }
  return {
    accountId: row.id,
    name: myProfile.name,
    classes,
    profile: myProfile,
    via: who.via,
    tokenRoom: who.tokenRoom,
    island,
    room,
    friends: friends.map((f) => {
      const shared = names.get(f.id);
      const fProfile = parseJson<Profile>(f.profile);
      return {
        id: f.id,
        nickname: shared?.nickname ?? fProfile.name,
        avatar: equippedOf(fProfile),
        myName: shared?.myName ?? myProfile.name,
        ...(shared ? { classmate: true } : {}),
      };
    }),
  };
}

/**
 * 老師進島：權杖要是大人、有老師身分，而且 gm 是他自己的班級；不是的話回傳 'bad'（4003，不透露班級存不存在）。
 */
export async function teacherJoinOf(db: Db, now: Date, token: string, gm: string): Promise<TeacherJoin | 'bad'> {
  const who = await lookupToken(db, token, now);
  if (!who || who.kind !== 'user') return 'bad';
  const room = (
    await db.query<{ code: string; name: string; chat_open: boolean | number; gifts_open: boolean | number; playground: unknown }>(
      `SELECT r.code, r.name, r.chat_open, r.gifts_open, r.playground FROM rooms r JOIN users u ON u.id = r.owner_id
       WHERE r.code = ? AND r.owner_id = ? AND u.is_teacher = 1`,
      [gm, who.userId],
    )
  )[0];
  return room ? { room: room.code, name: room.name, flags: flagsOf(room) } : 'bad';
}
