import { describe, expect, it } from 'vitest';
import { applySizeEdits, check, FADE_EDITS, PLANET_EDITS, SIZE_EDITS, stripLive } from '../scripts/parity.mjs';

// Proof A: the live page is the approved Deep Field mockup (ad7d63c) plus a marked live layer, nothing else.
describe('web/ is the approved mockup plus the marked live layer', () => {
  it('web/app.js minus the live layer is the ad7d63c script, byte for byte', () => {
    expect(check().script).toBeNull();
  });
  it('web/index.html is the ad7d63c page with only the CSP-forced changes', () => {
    expect(check().index).toBeNull();
  });
  it('the only mockup lines changed are the six sizing lines Sam asked for', () => {
    expect(SIZE_EDITS).toHaveLength(6);
    expect(() => applySizeEdits('nothing to edit')).toThrow(/matches 0 times/);
  });
  it('the only other mockup lines changed are the four fade lines Sam asked for', () => {
    expect(FADE_EDITS).toHaveLength(4);
  });
  it('the planets change exactly one mockup line: the white core becomes the fallback', () => {
    expect(PLANET_EDITS).toHaveLength(1);
  });
  it('stripLive drops marked blocks and lines and rejects malformed markers', () => {
    expect(stripLive('a\n// live:begin\nx\n// live:end\nb\nif (y) { // live\nc')).toBe('a\nb\nc');
    expect(() => stripLive('// live:begin\nx')).toThrow(/unclosed/);
    expect(() => stripLive('// live:end')).toThrow(/without/);
  });
});
