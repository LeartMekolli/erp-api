import { Logger } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { ConfigService } from '../../config/config.service';
import { normalizeEmail } from '../identity/email';

export const MAILER = Symbol('MAILER');

export interface MailMessage {
  /** An address, "Name <address>", or a name and address. */
  from: string | { name: string; address: string };
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** How email leaves the system (D88). The provider is configuration. */
export interface Mailer {
  send(message: MailMessage): Promise<{ providerId: string }>;
}

/**
 * Nodemailer over SMTP: Mailpit locally, Resend's SMTP endpoint in
 * production (plan N7). Only `SMTP_URL` differs between them.
 */
export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  private readonly allowedRecipients: string[] | null;
  private readonly logger = new Logger('SmtpMailer');

  constructor(config: ConfigService) {
    this.transport = createTransport(config.get('SMTP_URL'));
    this.allowedRecipients = config.get('MAIL_ALLOWED_RECIPIENTS');
  }

  async send(message: MailMessage): Promise<{ providerId: string }> {
    // A dropped mail still returns a providerId, so EmailHandler records it as sent and never retries.
    // The address stays out of the log; the delivery log already holds it.
    if (this.allowedRecipients && !this.allowedRecipients.includes(normalizeEmail(message.to))) {
      this.logger.log('Email dropped: recipient not in MAIL_ALLOWED_RECIPIENTS');
      return { providerId: 'dropped:not-allowed' };
    }
    const info = (await this.transport.sendMail(message)) as { messageId: string };
    return { providerId: info.messageId };
  }
}
