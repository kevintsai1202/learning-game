/**
 * Cloudflare Durable Object 即時中樞（RealtimeHubDO）：
 * 負責管理全站的 WebSocket /ws 連線，內部複用既有 server/hub.ts 的房間、島嶼互訪與對戰邏輯。
 * 同時暴露 RPC 方法給 Worker 的 HTTP 路由呼叫（查詢線上人數、在線位置、踢線、通知存檔或禮物更新）。
 */
import type { D1Database, DurableObjectNamespace, DurableObjectState, Fetcher, WebSocket as CfWebSocket } from '@cloudflare/workers-types';
import { DurableObject } from 'cloudflare:workers';
import { openD1, type Db } from './db';
import { Hub, type HubConn } from './hub';
import { joinInfoOf, teacherJoinOf } from './realtimeAuth';
import type { TokenVia } from './tokens';
import { parseClientMessage, type RoomFlags, type ServerMessage } from '../src/online/realtime';
import type { MemberSummary } from '../src/online/protocol';
import type { Profile } from '../src/store/save';

/** Cloudflare Worker 環境綁定與環境變數 */
export interface WorkerEnv {
  DB: D1Database;
  REALTIME_HUB: DurableObjectNamespace<RealtimeHubDO>;
  ASSETS: Fetcher;
  ALLOWED_ORIGINS?: string;
  GOOGLE_CLIENT_ID?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  LLM_REASONING_EFFORT?: string;
  MAIL_SMTP_USERNAME?: string;
  MAIL_SMTP_PASSWORD?: string;
  MAIL_FROM?: string;
  ADMIN_EMAILS?: string;
}

/** 單一 WebSocket 訊息上限（4 KB） */
const MAX_PAYLOAD = 4 * 1024;
/** 預設允許的前端來源 */
const DEFAULT_ORIGINS = 'https://learning-island.aibidding.tw,https://kevintsai1202.github.io';

/**
 * 即時連線中樞 Durable Object（單一實例 `main` 管理全部班級島與私人島）。
 */
export class RealtimeHubDO extends DurableObject<WorkerEnv> {
  private readonly db: Db;
  private readonly hub: Hub;
  private readonly allowed: Set<string>;
  /** 目前連線中的 WebSocket 集合，用於在有人連線時才開啟 100ms 廣播計時器 */
  private readonly sockets = new Set<CfWebSocket>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx as unknown as ConstructorParameters<typeof DurableObject<WorkerEnv>>[0], env);
    this.db = openD1(env.DB);
    this.hub = new Hub();
    const origins = (env.ALLOWED_ORIGINS ?? DEFAULT_ORIGINS)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    this.allowed = new Set(origins);
  }

  /** 有人在線上時開啟 100ms 位置廣播計時器；無人時停掉節省資源 */
  private syncTimer(): void {
    if (this.sockets.size > 0 && this.flushTimer === null) {
      this.flushTimer = setInterval(() => this.hub.flush(), 100);
    } else if (this.sockets.size === 0 && this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /** 處理 /ws WebSocket 升級請求 */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Upgrade Required', { status: 426 });
    }
    const origin = request.headers.get('origin');
    if (origin && !this.allowed.has(origin)) {
      return new Response('Forbidden', { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as unknown as [CfWebSocket, CfWebSocket];
    server.accept();
    this.sockets.add(server);
    this.syncTimer();

    const conn: HubConn = {
      send: (msg) => {
        try {
          if (server.readyState === 1) server.send(JSON.stringify(msg));
        } catch {
          // 忽略已關閉連線的傳送錯誤
        }
      },
      close: (code, reason) => {
        try {
          server.close(code, reason);
        } catch {
          // 忽略重複關閉
        }
      },
    };

    let authed = false;
    let authing = false;
    let cleaned = false;
    const helloTimer = setTimeout(() => {
      if (!authed) conn.close(4002, 'no hello');
    }, 5000);

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(helloTimer);
      if (authed) this.hub.leave(conn);
      this.sockets.delete(server);
      this.syncTimer();
    };

    server.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string' || new TextEncoder().encode(ev.data).byteLength > MAX_PAYLOAD) {
        conn.close(1008, 'bad message');
        return;
      }
      const msg = parseClientMessage(ev.data);
      if (!msg) {
        conn.close(1008, 'bad message');
        return;
      }
      if (!authed) {
        if (authing) return;
        if (msg.t !== 'hello') {
          conn.close(1008, 'hello first');
          return;
        }
        authing = true;
        const gm = msg.gm;
        const now = new Date();
        const lookup: Promise<(() => void) | null> = gm
          ? teacherJoinOf(this.db, now, msg.token, gm).then((info) => (info === 'bad' ? null : () => this.hub.joinTeacher(conn, info)))
          : joinInfoOf(this.db, now, msg.token, msg.island, msg.room).then((info) => (info === 'bad' ? null : () => this.hub.join(conn, info)));
        void lookup
          .then((enter) => {
            if (server.readyState !== 1) return;
            if (!enter) {
              conn.close(4003, 'bad token');
              return;
            }
            authed = true;
            clearTimeout(helloTimer);
            enter();
          })
          .catch(() => conn.close(1011, 'server error'));
        return;
      }
      switch (msg.t) {
        case 'move':
          this.hub.move(conn, msg.x, msg.z, msg.h, msg.a);
          break;
        case 'where':
          this.hub.where(conn, msg.zone);
          break;
        case 'say':
          this.hub.say(conn, msg.phrase);
          break;
        case 'go':
          this.hub.goTo(conn, msg.island, msg.room);
          break;
        case 'announce':
          this.hub.announce(conn, msg.text);
          break;
        case 'summon':
          this.hub.summon(conn);
          break;
        case 'doing':
          this.hub.doing(conn, msg.label);
          break;
        case 'island':
          this.hub.setOpen(conn, msg.open);
          break;
        case 'visit':
          this.hub.visit(conn, msg.to);
          break;
        case 'kickVisitor':
          this.hub.kickVisitor(conn, msg.id);
          break;
        case 'duelInvite':
          this.hub.duelInvite(conn, msg);
          break;
        case 'duelCancel':
          this.hub.duelCancel(conn);
          break;
        case 'duelReply':
          this.hub.duelReply(conn, msg);
          break;
        case 'duelMove':
          this.hub.duelMove(conn, msg);
          break;
        case 'duelLeave':
          this.hub.duelLeave(conn);
          break;
        case 'hello':
          conn.close(1008, 'already logged in');
          break;
      }
    });

    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
  }

  // ---------- Durable Object RPC 方法（供 Worker HTTP 路由呼叫） ----------

  /** 查詢單一帳號是否在線上 */
  isOnline(accountId: string): boolean {
    return this.hub.isOnline(accountId);
  }

  /** 查詢單一帳號在哪一座島／哪個區域 */
  whereOf(accountId: string, roomCode: string): MemberSummary['where'] {
    return this.hub.whereOf(accountId, roomCode);
  }

  /** 批次查詢班上所有帳號的在線位置，減少 RPC 往返次數 */
  whereMany(accountIds: string[], roomCode: string): Record<string, MemberSummary['where']> {
    const out: Record<string, MemberSummary['where']> = {};
    for (const id of accountIds) out[id] = this.hub.whereOf(id, roomCode);
    return out;
  }

  /** 目前在線孩子與老師人數 */
  stats(): { kids: number; teachers: number } {
    return this.hub.stats();
  }

  /** 存檔改變：通知本人裝置同步並更新島上其他人看到的外觀 */
  profileChanged(accountId: string, rev: number, profile: Profile): void {
    this.hub.profileChanged(accountId, rev, profile);
  }

  /** 老師修改班級設定（聊天、送禮、遊樂場） */
  roomSettings(code: string, flags: RoomFlags): void {
    this.hub.roomSettings(code, flags);
  }

  /** 老師修改班級題庫或教材版本：通知線上孩子重抓 */
  roomContent(code: string): void {
    this.hub.roomContent(code);
  }

  /** 孩子班級資格變動：讓連線以 4005 重新上線取得新名單 */
  reconnect(accountId: string): void {
    this.hub.reconnect(accountId);
  }

  /** 踢下線（刪除角色、重設密碼、換教室密碼） */
  kick(accountId: string, reason: string, via?: TokenVia, roomCode?: string): void {
    this.hub.kick(accountId, reason, via, roomCode);
  }

  /** 離開某一班（該班連線踢下線，其他連線以 4005 重連） */
  leftClass(accountId: string, roomCode: string, reason: string): void {
    this.hub.leftClass(accountId, roomCode, reason);
  }

  /** 推播通知（新禮物、新老師獎勵） */
  notify(accountId: string, msg: ServerMessage): void {
    this.hub.notify(accountId, msg);
  }
}
