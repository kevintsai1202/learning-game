/**
 * Cloudflare Worker 進入點：
 * - /ws 轉交給 RealtimeHubDO（Durable Object）處理即時連線
 * - /api/* 與 /healthz 由 Hono app + D1 處理
 * - 靜態前端資源由 Workers Static Assets（env.ASSETS）在邊緣直接提供
 * - 每小時 Cron（scheduled）執行禮物過期退款與資料表過期紀錄清理
 */
import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';
import { createApp } from './app';
import { openD1, pruneAppliedOps } from './db';
import { expireGifts } from './gifts';
import { googleFromEnv, type GoogleConfig } from './google';
import { createMailer, type Mailer } from './mail';
import { createCloudflareSmtpTransport } from './smtpSocket';
import { generatorFromEnv, type QuestionGenerator } from './ai';
import { pruneAiUsage } from './classContent';
import { pruneAiReports } from './analysis';
import { pruneVisits } from './admin';
import { pruneAiJobs } from './aiJobs';
import { adminEmailsFromEnv } from './adminStats';
import { LoginLimiter, RateLimiter } from './auth';
import { RealtimeHubDO, type WorkerEnv } from './hubDO';

export { RealtimeHubDO };

/** 預設允許跨網域呼叫的前端來源 */
const DEFAULT_ORIGINS = 'https://learning-island.aibidding.tw,https://kevintsai1202.github.io';

/** 同一個 isolate 內快取的無狀態服務設定與速率限制器 */
interface CachedServices {
  key: string;
  google: GoogleConfig | null;
  mailer: Mailer;
  ai: QuestionGenerator | null;
  adminEmails: string[];
  allowedOrigins: string[];
  limiter: LoginLimiter;
  flood: RateLimiter;
}

let cachedServices: CachedServices | null = null;

/** 依 Worker 環境變數初始化並快取共用服務（Google JWKS 快取、寄信器、AI 出題器、速率限制器） */
function getServices(env: WorkerEnv): CachedServices {
  const key = [
    env.ALLOWED_ORIGINS ?? '',
    env.GOOGLE_CLIENT_ID ?? '',
    env.LLM_API_KEY ?? '',
    env.LLM_BASE_URL ?? '',
    env.LLM_MODEL ?? '',
    env.LLM_REASONING_EFFORT ?? '',
    env.MAIL_SMTP_USERNAME ?? '',
    env.MAIL_FROM ?? '',
    env.ADMIN_EMAILS ?? '',
  ].join('\0');
  if (cachedServices && cachedServices.key === key) return cachedServices;

  const envMap = env as unknown as Record<string, string | undefined>;
  const google = googleFromEnv(envMap);
  const { mailer, warnings } = createMailer(envMap, { createTransport: createCloudflareSmtpTransport });
  for (const w of warnings) console.warn(w);
  const ai = generatorFromEnv(envMap);
  const adminEmails = adminEmailsFromEnv(envMap, !!google);
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? DEFAULT_ORIGINS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  cachedServices = {
    key,
    google,
    mailer,
    ai,
    adminEmails,
    allowedOrigins,
    limiter: new LoginLimiter(() => Date.now()),
    flood: new RateLimiter(() => Date.now(), 300),
  };
  return cachedServices;
}

export default {
  /** 處理 HTTP 與 WebSocket 請求 */
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const hubStub = env.REALTIME_HUB.getByName('main');

    if (url.pathname === '/ws') {
      return hubStub.fetch(request as never) as unknown as Promise<Response>;
    }

    // 非 API／健康檢查路徑交由 Workers Static Assets 提供（搭配 run_worker_first 作為備援）
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/healthz') {
      return env.ASSETS.fetch(request as never) as unknown as Promise<Response>;
    }

    const db = openD1(env.DB);
    const svc = getServices(env);
    /** 註冊非同步 RPC 與背景任務到當前請求的 ExecutionContext */
    const bg = (p: Promise<unknown>) => {
      ctx.waitUntil(p.catch((err) => console.error('背景任務錯誤', err)));
    };

    const app = createApp({
      db,
      allowedOrigins: svc.allowedOrigins,
      google: svc.google,
      mailer: svc.mailer,
      ai: svc.ai,
      adminEmails: svc.adminEmails,
      limiter: svc.limiter,
      flood: svc.flood,
      isOnline: (id) => hubStub.isOnline(id),
      whereOf: (id, room) => hubStub.whereOf(id, room),
      whereMany: (ids, room) => hubStub.whereMany(ids, room),
      liveStats: () => hubStub.stats(),
      onProfileChanged: (id, rev, profile) => bg(hubStub.profileChanged(id, rev, profile)),
      onRoomChanged: (code, flags) => bg(hubStub.roomSettings(code, flags)),
      onRoomContent: (code) => bg(hubStub.roomContent(code)),
      onClassChanged: (id) => bg(hubStub.reconnect(id)),
      onKick: (id, reason, via, room) => bg(hubStub.kick(id, reason, via, room)),
      onLeftClass: (id, room, reason) => bg(hubStub.leftClass(id, room, reason)),
      onGift: (id) => bg(hubStub.notify(id, { t: 'gift' })),
      onReward: (id) => bg(hubStub.notify(id, { t: 'reward' })),
      waitUntil: bg,
    });

    return app.fetch(request, env, ctx as never);
  },

  /** 每小時 Cron 排程：清理過期禮物並退款、清除過期去重／AI／造訪紀錄 */
  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    const db = openD1(env.DB);
    const hubStub = env.REALTIME_HUB.getByName('main');
    const now = new Date();
    const bg = (p: Promise<unknown>) => {
      ctx.waitUntil(p.catch((err) => console.error('排程背景任務錯誤', err)));
    };
    ctx.waitUntil(
      Promise.allSettled([
        expireGifts({
          db,
          onProfileChanged: (id, rev, profile) => bg(hubStub.profileChanged(id, rev, profile)),
          onGift: (id) => bg(hubStub.notify(id, { t: 'gift' })),
        }),
        pruneAppliedOps(db, now),
        pruneAiUsage(db, now),
        pruneAiReports(db, now),
        pruneVisits(db, now),
        pruneAiJobs(db, now),
      ]).then((results) => {
        for (const r of results) {
          if (r.status === 'rejected') console.error('排程清理失敗', r.reason);
        }
      }),
    );
  },
};
