import { ConfigService } from '../../config/config.service';
import type { Env } from '../../config/env';
import { SmtpMailer } from './mailer';

function buildMailer(allowed: string[] | null) {
  const sendMail = jest.fn().mockResolvedValue({ messageId: 'msg-1' });
  const env = { SMTP_URL: 'smtp://localhost:1025', MAIL_ALLOWED_RECIPIENTS: allowed } as Env;
  const mailer = new SmtpMailer(new ConfigService(env));
  (mailer as unknown as { transport: { sendMail: jest.Mock } }).transport = { sendMail };
  return { mailer, sendMail };
}

function message(to: string) {
  return { from: 'noreply@example.com', to, subject: 'Hi', text: 'Hi', html: '<p>Hi</p>' };
}

describe('SmtpMailer', () => {
  it('sends to a listed address, whatever its case', async () => {
    const { mailer, sendMail } = buildMailer(['me@example.com']);

    const result = await mailer.send(message('ME@example.com'));

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ providerId: 'msg-1' });
  });

  it('drops mail to an address that is not listed, without calling the transport', async () => {
    const { mailer, sendMail } = buildMailer(['me@example.com']);

    const result = await mailer.send(message('owner@demo.example.test'));

    expect(sendMail).not.toHaveBeenCalled();
    expect(result).toEqual({ providerId: 'dropped:not-allowed' });
  });

  it('sends to any address when there is no list', async () => {
    const { mailer, sendMail } = buildMailer(null);

    const result = await mailer.send(message('anyone@example.org'));

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ providerId: 'msg-1' });
  });
});
