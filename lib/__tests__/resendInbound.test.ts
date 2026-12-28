import { describe, expect, it } from 'vitest';
import { forwardInboundSupportEmail } from '../server/email';

describe('forwardInboundSupportEmail', () => {
  it('sends a DMARC-safe copy with Reply-To customer and idempotency key', async () => {
    const captured: {
      payload: Record<string, unknown> | null;
      options: Record<string, unknown> | null;
    } = { payload: null, options: null };

    const mockResend = {
      emails: {
        receiving: {
          async get(id: string) {
            expect(id).toBe('email_in_123');
            return {
              data: {
                id,
                from: 'Jane Customer <jane@client.com>',
                to: ['support@egretbill.com'],
                subject: 'Refund question <script>',
                text: 'Hi, I need help with my invoice.',
                html: '<p>Hi, I need help with my invoice.</p>',
                reply_to: [],
                attachments: [
                  {
                    id: 'att_1',
                    filename: 'receipt.pdf',
                    size: 2048,
                    content_type: 'application/pdf',
                    content_id: null,
                  },
                ],
              },
              error: null,
              headers: null,
            };
          },
        },
        async send(payload: Record<string, unknown>, options?: Record<string, unknown>) {
          captured.payload = payload;
          captured.options = options ?? null;
          return { data: { id: 'email_fwd_456' }, error: null, headers: null };
        },
      },
    };

    const result = await forwardInboundSupportEmail({
      emailId: 'email_in_123',
      from: 'Jane Customer <jane@client.com>',
      to: ['support@egretbill.com'],
      subject: 'Refund question <script>',
      resendClient: mockResend as never,
    });

    expect(result).toEqual({ forwarded: true, id: 'email_fwd_456' });
    expect(captured.payload?.from).toBe('EgretBill Support <support@mail.egretbill.com>');
    expect(captured.payload?.to).toBe('nikhilkhanpara@gmail.com');
    expect(captured.payload?.replyTo).toBe('jane@client.com');
    expect(String(captured.payload?.html)).toContain('&lt;script&gt;');
    expect(String(captured.payload?.text)).toContain('receipt.pdf (2048 bytes)');
    expect(captured.options?.idempotencyKey).toBe('inbound-fwd:email_in_123');
  });

  it('prevents loops from the forwarder address', async () => {
    let fetched = false;
    const mockResend = {
      emails: {
        receiving: {
          async get() {
            fetched = true;
            return { data: null, error: null, headers: null };
          },
        },
        async send() {
          return { data: null, error: null, headers: null };
        },
      },
    };

    const result = await forwardInboundSupportEmail({
      emailId: 'email_loop',
      from: 'EgretBill Support <support@mail.egretbill.com>',
      to: ['support@egretbill.com'],
      resendClient: mockResend as never,
    });

    expect(result).toEqual({ forwarded: false, reason: 'ignored_sender_loop' });
    expect(fetched).toBe(false);
  });

  it('ignores unmatched recipient domains', async () => {
    const result = await forwardInboundSupportEmail({
      emailId: 'email_other',
      from: 'alice@example.com',
      to: ['someone@unrelated.org'],
      resendClient: {
        emails: {
          receiving: {
            async get() {
              throw new Error('should not fetch');
            },
          },
          async send() {
            throw new Error('should not send');
          },
        },
      } as never,
    });

    expect(result).toEqual({ forwarded: false, reason: 'ignored_unmatched_recipient' });
  });

  it('allows dynamic RESEND_EMAIL_DOMAIN and its root domain during domain transitions', async () => {
    const prev = process.env.RESEND_EMAIL_DOMAIN;
    process.env.RESEND_EMAIL_DOMAIN = 'mail.transition-example.test';
    try {
      const captured: Record<string, unknown>[] = [];
      const result = await forwardInboundSupportEmail({
        emailId: 'email_dyn_1',
        from: 'buyer@client.com',
        to: ['support@transition-example.test'],
        subject: 'Hello',
        resendClient: {
          emails: {
            receiving: {
              async get(id: string) {
                return {
                  data: {
                    id,
                    from: 'buyer@client.com',
                    to: ['support@transition-example.test'],
                    subject: 'Hello',
                    text: 'Hi',
                    html: '<p>Hi</p>',
                    reply_to: [],
                    attachments: [],
                  },
                  error: null,
                  headers: null,
                };
              },
            },
            async send(payload: Record<string, unknown>) {
              captured.push(payload);
              return { data: { id: 'email_fwd_dyn' }, error: null, headers: null };
            },
          },
        } as never,
      });
      expect(result).toEqual({ forwarded: true, id: 'email_fwd_dyn' });
      expect(captured[0]?.from).toBe('EgretBill Support <support@mail.transition-example.test>');
    } finally {
      if (prev === undefined) delete process.env.RESEND_EMAIL_DOMAIN;
      else process.env.RESEND_EMAIL_DOMAIN = prev;
    }
  });
});
