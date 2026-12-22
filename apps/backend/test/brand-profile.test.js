import { describe, it, expect } from 'vitest';
import brand from '../brand-profile.js';

const { validateBrandPatch, BRAND_FIELDS, RETENTION_OFFER_FIELDS } = brand;

describe('validateBrandPatch (#350)', () => {
  it('ignores fields that are not brand fields and leaves absent fields alone', () => {
    const result = validateBrandPatch({ name: 'Acme', contract_id: 'C1', tagline: 'Fast pay' });
    expect(result).toEqual({ ok: true, patch: { tagline: 'Fast pay' } });
  });

  it('accepts a full, valid brand profile and normalizes the accent color', () => {
    const result = validateBrandPatch({
      tagline: 'Subscriptions made simple',
      support_email: 'help@acme.example',
      website_url: 'https://acme.example',
      logo_url: 'https://cdn.acme.example/logo.png',
      banner_url: 'http://acme.example/banner.jpg',
      accent_color: '#4F46E5',
    });
    expect(result.ok).toBe(true);
    expect(result.patch.accent_color).toBe('#4f46e5');
    expect(result.patch.website_url).toBe('https://acme.example');
  });

  it('treats empty strings and nulls as clearing a field', () => {
    const result = validateBrandPatch({ logo_url: '   ', tagline: '', accent_color: null });
    expect(result).toEqual({
      ok: true,
      patch: { logo_url: null, tagline: null, accent_color: null },
    });
  });

  it('rejects malformed emails, URLs and colors with field-level errors', () => {
    const result = validateBrandPatch({
      support_email: 'not-an-email',
      website_url: 'javascript:alert(1)',
      logo_url: 'not a url',
      accent_color: 'red',
    });
    expect(result.ok).toBe(false);
    expect(Object.keys(result.errors).sort()).toEqual(
      ['accent_color', 'logo_url', 'support_email', 'website_url'],
    );
  });

  it('enforces length limits on the tagline and URLs', () => {
    const longTagline = 'x'.repeat(161);
    const longUrl = `https://example.com/${'a'.repeat(2100)}`;
    const result = validateBrandPatch({ tagline: longTagline, banner_url: longUrl });
    expect(result.ok).toBe(false);
    expect(result.errors.tagline).toMatch(/160/);
    expect(result.errors.banner_url).toMatch(/2048/);
  });

  it('rejects non-string values', () => {
    const result = validateBrandPatch({ tagline: 42, accent_color: ['#000000'] });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual({ tagline: 'must be a string', accent_color: 'must be a string' });
  });

  it('exposes exactly the brand columns the migration creates', () => {
    expect(BRAND_FIELDS).toEqual([
      'tagline',
      'support_email',
      'website_url',
      'logo_url',
      'banner_url',
      'accent_color',
    ]);
  });
});

describe('validateBrandPatch — retention offer fields (#510)', () => {
  it('accepts valid retention offer percent and cycles', () => {
    const result = validateBrandPatch({ retention_offer_percent: 50, retention_offer_cycles: 2 });
    expect(result).toEqual({ ok: true, patch: { retention_offer_percent: 50, retention_offer_cycles: 2 } });
  });

  it('accepts string numbers for retention fields (coerces to integer)', () => {
    const result = validateBrandPatch({ retention_offer_percent: '20', retention_offer_cycles: '3' });
    expect(result).toEqual({ ok: true, patch: { retention_offer_percent: 20, retention_offer_cycles: 3 } });
  });

  it('clears the offer when both fields are null', () => {
    const result = validateBrandPatch({ retention_offer_percent: null, retention_offer_cycles: null });
    expect(result).toEqual({ ok: true, patch: { retention_offer_percent: null, retention_offer_cycles: null } });
  });

  it('rejects retention_offer_percent of 0', () => {
    const result = validateBrandPatch({ retention_offer_percent: 0 });
    expect(result.ok).toBe(false);
    expect(result.errors.retention_offer_percent).toMatch(/1 and 99/);
  });

  it('rejects retention_offer_percent of 100', () => {
    const result = validateBrandPatch({ retention_offer_percent: 100 });
    expect(result.ok).toBe(false);
    expect(result.errors.retention_offer_percent).toMatch(/1 and 99/);
  });

  it('rejects retention_offer_cycles of 0', () => {
    const result = validateBrandPatch({ retention_offer_cycles: 0 });
    expect(result.ok).toBe(false);
    expect(result.errors.retention_offer_cycles).toMatch(/1 and 12/);
  });

  it('rejects retention_offer_cycles greater than 12', () => {
    const result = validateBrandPatch({ retention_offer_cycles: 13 });
    expect(result.ok).toBe(false);
    expect(result.errors.retention_offer_cycles).toMatch(/1 and 12/);
  });

  it('rejects non-integer retention_offer_percent', () => {
    const result = validateBrandPatch({ retention_offer_percent: 10.5 });
    expect(result.ok).toBe(false);
  });

  it('ignores retention fields when not present', () => {
    const result = validateBrandPatch({ tagline: 'Hello' });
    expect(result).toEqual({ ok: true, patch: { tagline: 'Hello' } });
    expect(result.patch).not.toHaveProperty('retention_offer_percent');
    expect(result.patch).not.toHaveProperty('retention_offer_cycles');
  });

  it('exposes RETENTION_OFFER_FIELDS', () => {
    expect(RETENTION_OFFER_FIELDS).toEqual(['retention_offer_percent', 'retention_offer_cycles']);
  });
});
