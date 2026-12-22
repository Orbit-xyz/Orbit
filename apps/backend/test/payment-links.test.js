import { describe, it, expect } from 'vitest';
import paymentLinks from '../payment-links.js';

const { createSchema } = paymentLinks;

const base = {
  plan_id: '6f1c2e4a-1b2c-4d3e-8f9a-0b1c2d3e4f5a',
  title: 'Monthly retainer',
  cta_text: 'Pay with USDC',
  accent_color: '#111827',
  redirect_url: null,
  collect_email: false,
  collect_discord: false,
};

describe('payment link create schema (#393)', () => {
  it('accepts the full payload the dashboard customizer sends', () => {
    const result = createSchema.safeParse({
      ...base,
      headline: '  Join the pro tier  ',
      logo_url: 'https://cdn.example.com/logo.png',
      terms_url: 'https://example.com/terms',
      redirect_url: 'https://example.com/thanks',
    });
    expect(result.success).toBe(true);
    expect(result.data.headline).toBe('Join the pro tier');
    expect(result.data.logo_url).toBe('https://cdn.example.com/logo.png');
  });

  it('accepts null branding fields, which the dashboard sends when they are left empty', () => {
    const result = createSchema.safeParse({ ...base, headline: null, logo_url: null, terms_url: null });
    expect(result.success).toBe(true);
  });

  it('still accepts a payload without branding fields', () => {
    expect(createSchema.safeParse(base).success).toBe(true);
  });

  it('rejects non-HTTPS logo and terms URLs', () => {
    expect(createSchema.safeParse({ ...base, logo_url: 'http://example.com/logo.png' }).success).toBe(false);
    expect(createSchema.safeParse({ ...base, terms_url: 'javascript:alert(1)' }).success).toBe(false);
  });

  it('rejects a headline over 160 characters and unknown keys', () => {
    expect(createSchema.safeParse({ ...base, headline: 'x'.repeat(161) }).success).toBe(false);
    expect(createSchema.safeParse({ ...base, merchant_id: 'someone-else' }).success).toBe(false);
  });
});
