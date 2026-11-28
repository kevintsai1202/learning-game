/**
 * 本機開發與 Playwright e2e 用的班級伺服器進入點（Node 24 + SQLite）：
 * 讀環境變數、開 SQLite 資料庫、啟動 HTTP 與即時連線（WebSocket /ws）。
 *
 * 正式環境部署於 Cloudflare Workers（進入點為 server/worker.ts）。
 */
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { migrate, pruneAppliedOps } from './db';
import { openDb } from './sqliteNode';
import { expireGifts } from './gifts';
import { googleFromEnv } from './google';
import { Hub } from './hub';
import { createMailer } from './mail';
import { createNodeSmtpTransport } from './mailNode';
import { generatorFromEnv } from './ai';
import { pruneAiUsage } from './classContent';
import { pruneAiReports } from './analysis';
import { pruneVisits } from './admin';
import { pruneAiJobs } from './aiJobs';
import { adminEmailsFromEnv } from './adminStats';
import { registerStatic } from './static';
import { attachRealtime } from './ws';

/** 預設允許的前端網址：vite dev 與 vite preview */
const DEFAULT_ORIGINS = 'http://localhost:5173,http://localhost:4183';
const DAY_MS = 24 * 3600 * 1000;
/** 多久掃一次過期的禮物（7 天沒收下就退款） */
const GIFT_SWEEP_MS = 3600 * 1000;

/** 啟動本機伺服器 */
async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  // 先檢查 Google 設定：測試模式的變數設錯就在開資料庫之前拒絕啟動
  const google = googleFromEnv(process.env);
  if (google?.testMode) console.warn('⚠️ Google 登入測試模式：接受測試金鑰簽的 token，只能用在 e2e，正式環境絕不能開。');
  // 寄信設定：測試信箱的變數設錯同樣拒絕啟動；SMTP 只設一半只警告（只列變數名稱）
  const { mailer, warnings: mailWarnings } = createMailer(process.env, { createTransport: createNodeSmtpTransport });
  for (const w of mailWarnings) console.warn(`⚠️ ${w}`);
  if (mailer.kind === 'outbox') console.warn('⚠️ 測試信箱模式：信放在記憶體、GET /api/test/mails 讀得到，只能用在 e2e，正式環境絕不能開。');
  if (mailer.kind === 'disabled') console.warn('寄信停用（沒有設定 MAIL_SMTP_USERNAME／MAIL_SMTP_PASSWORD）：註冊照常，驗證信與重設密碼信不會寄出。');
  // 老師 AI 出題：假出題器的變數設錯同樣拒絕啟動；沒有 LLM_API_KEY 就不開
  const ai = generatorFromEnv(process.env);
  if (ai && process.env.TEST_AI_FAKE === '1') console.warn('⚠️ 假出題器模式：AI 出題回固定的測試題目，只能用在 e2e，正式環境絕不能開。');
  if (!ai) console.warn('AI 出題停用（沒有設定 LLM_API_KEY）：班級題庫照常，老師頁面不顯示 AI 出題。');
  // 營運者監控：有設 ADMIN_EMAILS 卻沒開 Google 登入就拒絕啟動
  const adminEmails = adminEmailsFromEnv(process.env, !!google);
  if (!adminEmails.length) console.warn('營運者監控停用（沒有設定 ADMIN_EMAILS）：匿名造訪照常計數。');

  const sqliteFile = process.env.SQLITE_FILE?.trim() || undefined;
  const db = await openDb({ sqliteFile });
  await migrate(db);
  const now = new Date();
  await pruneAppliedOps(db, now);
  await pruneAiUsage(db, now);
  await pruneAiReports(db, now);
  await pruneVisits(db, now);
  await pruneAiJobs(db, now);

  // 每天清一次：同步去重紀錄（30 天）、AI 出題數紀錄（7 天）、AI 分析結果（30 天）、匿名造訪（90 天）
  const pruneTimer = setInterval(() => {
    const t = new Date();
    void pruneAppliedOps(db, t).catch(console.error);
    void pruneAiUsage(db, t).catch(console.error);
    void pruneAiReports(db, t).catch(console.error);
    void pruneVisits(db, t).catch(console.error);
    void pruneAiJobs(db, t).catch(console.error);
  }, DAY_MS);

  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? DEFAULT_ORIGINS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // 即時中樞：誰在線上、位置、公頻；HTTP 路由在存檔改變、老師管理時通知它
  const hub = new Hub();
  const app = createApp({
    db,
    allowedOrigins,
    google,
    mailer,
    isOnline: (id) => hub.isOnline(id),
    adminEmails,
    liveStats: () => hub.stats(),
    whereOf: (id, room) => hub.whereOf(id, room),
    onProfileChanged: (id, rev, profile) => hub.profileChanged(id, rev, profile),
    onRoomChanged: (code, flags) => hub.roomSettings(code, flags),
    onRoomContent: (code) => hub.roomContent(code),
    onClassChanged: (id) => hub.reconnect(id),
    onKick: (id, reason, via, room) => hub.kick(id, reason, via, room),
    onLeftClass: (id, room, reason) => hub.leftClass(id, room, reason),
    onGift: (id) => hub.notify(id, { t: 'gift' }),
    onReward: (id) => hub.notify(id, { t: 'reward' }),
    ai,
  });

  if (process.env.STATIC_DIR) registerStatic(app, process.env.STATIC_DIR);

  // 過期的禮物：啟動時與每小時退款給送禮人（退款一樣通知送禮人的裝置）
  const sweepGifts = () =>
    void expireGifts({ db, onProfileChanged: (id, rev, profile) => hub.profileChanged(id, rev, profile), onGift: (id) => hub.notify(id, { t: 'gift' }) }).catch(console.error);
  sweepGifts();
  const giftTimer = setInterval(sweepGifts, GIFT_SWEEP_MS);

  const server = serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
    console.log(
      `班級伺服器啟動：port ${info.port}，資料庫 ${sqliteFile ? `SQLite (${sqliteFile})` : 'SQLite (:memory:)'}，Google 登入 ${google ? (google.testMode ? '測試模式' : '開啟') : '關閉'}，前端 ${process.env.STATIC_DIR || '不提供'}，允許 ${allowedOrigins.join(', ')}`,
    );
  });

  const realtime = attachRealtime(server, { db, hub, allowedOrigins });

  /** 收到停止訊號：關閉即時連線、停止接受連線、關閉資料庫 */
  const shutdown = () => {
    clearInterval(pruneTimer);
    clearInterval(giftTimer);
    realtime.close();
    server.close(() => void db.close().finally(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('伺服器啟動失敗', err);
  process.exit(1);
});
