/**
 * 本機 Node 環境使用的 SMTP 傳輸轉接層（nodemailer）。
 * 獨立成檔避免 server/mail.ts 在 Cloudflare Workers 打包時引入 Node 專用套件。
 */
import nodemailer from 'nodemailer';
import type { MailTransport, smtpOptions } from './mail';

/** 建立 Node 環境的 nodemailer SMTP 傳輸器 */
export function createNodeSmtpTransport(options: ReturnType<typeof smtpOptions>): MailTransport {
  return nodemailer.createTransport(options) as unknown as MailTransport;
}
