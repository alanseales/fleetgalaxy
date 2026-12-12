import { describe, expect, it } from 'vitest';
import { redact, redactString } from '../src/redact.mjs';

describe('redactString', () => {
  it('masks the local part of an email and keeps the domain', () => {
    expect(redactString('mail someone@example.com today')).toBe('mail s******@example.com today');
    expect(redactString('al@x.io')).toBe('a**@x.io');
  });
  it('replaces vendor-shaped keys whatever they are called', () => {
    expect(redactString('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123')).toBe('[redacted]');
    expect(redactString('token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345')).toBe('token [redacted]');
    expect(redactString('xoxb-1234567890-abcdefghij')).toBe('[redacted]');
    expect(redactString('AKIAIOSFODNN7EXAMPLE')).toBe('[redacted]');
    expect(redactString('Authorization: Bearer abc.def.ghi.jkl-mno')).toBe('Authorization: [redacted]');
  });
  it('replaces a bare Stripe key with an underscore after sk', () => {
    expect(redactString('key sk_live_' + 'abcdefghijklmnop1234 end')).toBe('key [redacted] end');
    expect(redactString('sk_test_' + 'abcdefghijklmnop1234')).toBe('[redacted]');
  });
  it('replaces JSON-shaped labelled secrets, keeping the quotes and the label', () => {
    expect(redactString('{"api_key": "abc def ghi jkl", "n": 1}')).toBe('{"api_key": "[redacted]", "n": 1}');
    expect(redactString("{'password': 'p w d 1234'}")).toBe("{'password': '[redacted]'}");
  });
  it('bounds its work on a hostile input', () => {
    const hostile = `${'a'.repeat(50_000)}key=${'b'.repeat(50_000)}`;
    const t0 = performance.now();
    const out = redactString(hostile);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(out.length).toBeLessThanOrEqual(20_000);
  });
  it('redacts a key that straddles the input cap instead of keeping its head', () => {
    const key = `ghp_${'Q'.repeat(36)}`;
    const text = `${'x '.repeat(9_995)}${key}`; // the key starts just before 20,000
    const out = redactString(text);
    expect(out).not.toMatch(/ghp_|Q{8}/);
    expect(out.endsWith('[redacted]')).toBe(true);
  });
  it('does not let a non-secret label consume past a real secret', () => {
    expect(redactString('a=x,api_key=abcdef123456')).toBe('a=x,api_key=[redacted]');
    expect(redactString('user=sam password=hunter2222 host=db')).toBe('user=sam password=[redacted] host=db');
  });
  it('stays linear on a long dash run', () => {
    const t0 = performance.now();
    redactString(`${'a-'.repeat(10_000)}key=abcdefghijkl`);
    expect(performance.now() - t0).toBeLessThan(200);
  });
  it('cuts an over-cap input back at a delimiter and keeps the tail redacted', () => {
    const out = redactString(`${'word '.repeat(5_000)}sk_live_${'Z'.repeat(24)} trailing`);
    expect(out.endsWith('[redacted]')).toBe(true);
    expect(out).not.toMatch(/sk_live|Z{8}/);
    expect(out.length).toBeLessThanOrEqual(20_000 + 10);
  });
  it('redacts a labelled secret whose label is longer than 40 characters', () => {
    expect(redactString('my_very_long_service_account_private_key_value=abcdefghijkl')).toBe(
      'my_very_long_service_account_private_key_value=[redacted]',
    );
    expect(redactString('plain_label_without_the_word=abcdefghijkl')).toBe('plain_label_without_the_word=abcdefghijkl');
  });
  it('replaces labelled secrets but keeps the label', () => {
    expect(redactString('STRIPE_SECRET_KEY=sk_test_1234567890abcdef')).toBe('STRIPE_SECRET_KEY=[redacted]');
    expect(redactString('password: "hunter22x"')).toBe('password: "[redacted]"');
    expect(redactString('API_TOKEN = tok_abcdefgh')).toBe('API_TOKEN = [redacted]');
  });
  it('strips the password from a credential-bearing URL', () => {
    // assembled at run time so the secret scanner never sees a connection string literal
    const url = ['postgres:/', '/user:', 's3cret', '@db.host/x'].join('');
    expect(redactString(url)).toBe('postgres://user:[redacted]@db.host/x');
  });
  it('redacts incoming webhook URLs whole', () => {
    expect(redactString('post to https://hooks.slack.com/services/T000/B000/XXXXXXXX now')).toBe(
      'post to [redacted] now',
    );
  });
  it('leaves ordinary text, short shas and ticket ids alone', () => {
    const s = 'gate154 green, 3,412 tests · CAL-3079 · 67d45a815 · push dev';
    expect(redactString(s)).toBe(s);
  });
  it('redacts a 40+ char hex blob but not a 9-char sha', () => {
    expect(redactString('a'.repeat(40))).toBe('[redacted]');
    expect(redactString('deadbeef1')).toBe('deadbeef1');
  });
});

describe('redact (deep)', () => {
  it('walks arrays and objects without mutating the input', () => {
    const input = { a: ['x@y.com', { b: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345' }], n: 3, z: null };
    const out = redact(input);
    expect(out).toEqual({ a: ['x**@y.com', { b: '[redacted]' }], n: 3, z: null });
    expect(input.a[0]).toBe('x@y.com');
  });
});

describe('redact keeps every key', () => {
  it('a key named __proto__ stays a key and never re-parents the output', () => {
    const out = redact(JSON.parse('{"repoNames":{"__proto__":"Q","constructor":"C"},"h":{"__proto__":{"fleet":"x"}}}'));
    expect(JSON.stringify(out)).toBe(
      '{"repoNames":{"__proto__":"Q","constructor":"C"},"h":{"__proto__":{"fleet":"x"}}}',
    );
    expect(Object.getPrototypeOf(out.h)).toBe(Object.prototype);
    expect(out.h.fleet).toBeUndefined();
  });
});
