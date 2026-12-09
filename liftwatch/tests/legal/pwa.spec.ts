import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const files = import.meta.glob(['../../public/manifest.webmanifest', '../../public/sw.js', '../../index.html', '../../method.html'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const manifest = JSON.parse(files['../../public/manifest.webmanifest']);
const sw = files['../../public/sw.js'];

/** Width and height from a PNG's IHDR chunk. */
function pngSize(path: string): [number, number] {
  const b = readFileSync(new URL(path, import.meta.url));
  expect([...b.slice(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
  const u32 = (o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  return [u32(16), u32(20)];
}

describe('installable app', () => {
  it('has a manifest that says it is a test version and starts at the app', () => {
    expect(manifest).toMatchObject({ short_name: 'LiftWatch', start_url: '/', scope: '/', display: 'standalone', lang: 'en-GB' });
    expect(manifest.name).toMatch(/test version/i);
    expect(manifest.description).toMatch(/not an authorisation to lift/);
    expect(manifest.description).not.toMatch(/\bsafe\b|clear to lift/i);
  });

  it('lists icons that exist at the sizes they claim, including a maskable one', () => {
    for (const icon of manifest.icons as { src: string; sizes: string }[]) {
      const [w, hgt] = icon.sizes.split('x').map(Number);
      expect(pngSize(`../../public${icon.src}`), icon.src).toEqual([w, hgt]);
    }
    expect(manifest.icons.some((i: { purpose: string }) => i.purpose === 'maskable')).toBe(true);
    expect(pngSize('../../public/apple-touch-icon.png')).toEqual([180, 180]);
  });

  it('every page links the manifest and the touch icon', () => {
    for (const p of ['../../index.html', '../../method.html']) {
      expect(files[p]).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
      expect(files[p]).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
    }
  });

  it('the service worker keeps every page, the icons and the manifest for offline use', () => {
    expect(sw).toMatch(/const CACHE = 'liftwatch-shell-v2';/);
    expect(sw).toContain("const PAGES = ['/', '/method', '/privacy', '/terms'];");
    for (const icon of manifest.icons as { src: string }[]) expect(sw).toContain(`'${icon.src}'`);
    expect(sw).toContain("'/manifest.webmanifest'");
    expect(sw).toMatch(/replace\(\/\\\.html\$\/, ''\)/); // /privacy.html falls back to the cached /privacy
  });
});
