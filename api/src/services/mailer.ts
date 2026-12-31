import nodemailer from 'nodemailer';
import { config } from '../config';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailMailer {
  send(message: EmailMessage): Promise<void>;
}

export interface SmtpMailerOptions {
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from?: string;
}

/**
 * SMTP mailer used by the outbox worker. Local development points at Mailpit
 * (no auth, plain SMTP); deployments can use any authenticated SMTP provider.
 */
export function createSmtpMailer(options: SmtpMailerOptions = {}): EmailMailer {
  const host = options.host ?? config.smtpHost;
  const port = options.port ?? config.smtpPort;
  const secure = options.secure ?? config.smtpSecure;
  const user = options.user ?? config.smtpUser;
  const pass = options.pass ?? config.smtpPass;
  const from = options.from ?? config.emailFrom;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user !== undefined && pass !== undefined ? { user, pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  return {
    async send(message: EmailMessage): Promise<void> {
      await transporter.sendMail({
        from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
    },
  };
}
