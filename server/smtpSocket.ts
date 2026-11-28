/**
 * Cloudflare Workers 原生 Gmail SMTPS（465 TLS）傳輸用戶端，透過 cloudflare:sockets 連線。
 * 供 server/worker.ts 注入給 server/mail.ts 使用，避免在 Workers 環境引入 Node 專用的 nodemailer。
 * 注意：不將 SMTP 伺服器回應原文放進錯誤訊息或記錄，避免外洩帳號資訊。
 */
import type {} from '@cloudflare/workers-types';
import { connect } from 'cloudflare:sockets';
import type { MailTransport } from './mail';

/** SMTP 傳輸連線設定 */
export interface SmtpSocketOptions {
  host: string;
  port: number;
  auth: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
}

/** 將字串編碼為標準 Base64（支援 UTF-8 中文） */
function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** 將 Base64 依 RFC 2045 每 76 字元換行 */
function wrapBase64(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join('\r\n');
}

/** 從「名稱 <email>」或純 email 取出信封地址 */
function extractAddress(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim();
}

/** 將含非 ASCII 字元的 From 顯示名稱轉成 RFC 2047 Base64 格式 */
function formatAddressHeader(raw: string): string {
  const m = /^(.*)<([^<>]+)>$/.exec(raw.trim());
  if (!m) return raw.trim();
  const display = m[1].trim().replace(/^"(.*)"$/, '$1');
  const addr = m[2].trim();
  if (!display) return `<${addr}>`;
  if (/^[\x20-\x7e]*$/.test(display)) return `"${display}" <${addr}>`;
  return `=?UTF-8?B?${toBase64(display)}?= <${addr}>`;
}

/** 建立帶有固定錯誤代碼的例外（對應 mailErrorMessage） */
function smtpErr(code: 'EAUTH' | 'ECONNECTION' | 'ETIMEDOUT' | 'ESOCKET' | 'ESMTP'): Error {
  return Object.assign(new Error(`SMTP_${code}`), { code });
}

/** 為非同步操作加上逾時限制 */
async function withTimeout<T>(p: Promise<T>, ms: number, code: 'ECONNECTION' | 'ETIMEDOUT'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(smtpErr(code)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 建立 Cloudflare Workers 用的 SMTPS MailTransport。
 */
export function createCloudflareSmtpTransport(options: SmtpSocketOptions): MailTransport {
  return {
    async sendMail(mail) {
      const socket = connect(
        { hostname: options.host, port: options.port },
        { secureTransport: 'on', allowHalfOpen: false },
      );
      const reader = (socket.readable as unknown as ReadableStream<Uint8Array>).getReader();
      const writer = (socket.writable as unknown as WritableStream<Uint8Array>).getWriter();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let buf = '';

      /** 讀取一筆完整的 SMTP 回應（支援多行 250-...），回傳 3 碼狀態數值 */
      const readReply = async (timeoutMs: number, timeoutCode: 'ECONNECTION' | 'ETIMEDOUT'): Promise<number> => {
        for (;;) {
          let nl = buf.indexOf('\n');
          while (nl >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            // 單行或最後一行的格式為「三位數字＋空白」
            if (/^\d{3} /.test(line)) return Number(line.slice(0, 3));
            nl = buf.indexOf('\n');
          }
          const chunk = await withTimeout(reader.read(), timeoutMs, timeoutCode);
          if (chunk.done) throw smtpErr('ESOCKET');
          buf += decoder.decode(chunk.value, { stream: true });
        }
      };

      /** 送出一行指令並檢查預期狀態碼 */
      const cmd = async (line: string, expected: number[], authStep = false): Promise<void> => {
        await withTimeout(writer.write(encoder.encode(`${line}\r\n`)), options.socketTimeout, 'ETIMEDOUT');
        const code = await readReply(options.socketTimeout, 'ETIMEDOUT');
        if (!expected.includes(code)) {
          if (authStep || code === 535 || code === 534) throw smtpErr('EAUTH');
          throw smtpErr('ESMTP');
        }
      };

      try {
        await withTimeout(socket.opened, options.connectionTimeout, 'ECONNECTION');
        const greeting = await readReply(options.greetingTimeout, 'ECONNECTION');
        if (greeting !== 220) throw smtpErr('ECONNECTION');

        await cmd('EHLO learning-island.aibidding.tw', [250]);
        await cmd('AUTH LOGIN', [334], true);
        await cmd(toBase64(options.auth.user), [334], true);
        await cmd(toBase64(options.auth.pass), [235], true);
        await cmd(`MAIL FROM:<${extractAddress(mail.from)}>`, [250]);
        await cmd(`RCPT TO:<${extractAddress(mail.to)}>`, [250, 251]);
        await cmd('DATA', [354]);

        const body = [
          `From: ${formatAddressHeader(mail.from)}`,
          `To: <${extractAddress(mail.to)}>`,
          `Subject: =?UTF-8?B?${toBase64(mail.subject)}?=`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=UTF-8',
          'Content-Transfer-Encoding: base64',
          '',
          wrapBase64(toBase64(mail.text)),
          '.',
        ].join('\r\n');
        await cmd(body, [250]);
        await withTimeout(writer.write(encoder.encode('QUIT\r\n')), options.socketTimeout, 'ETIMEDOUT').catch(() => undefined);
      } catch (err) {
        if ((err as { code?: string })?.code) throw err;
        throw smtpErr('ESOCKET');
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // 忽略鎖定釋放錯誤
        }
        try {
          writer.releaseLock();
        } catch {
          // 忽略鎖定釋放錯誤
        }
        await socket.close().catch(() => undefined);
      }
    },
  };
}
