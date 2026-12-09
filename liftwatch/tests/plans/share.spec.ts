import { describe, expect, it } from 'vitest';
import { canShareFiles, shareFile, type ShareNavigator } from '../../src/ui/share';

const file = new File(['%PDF'], 'LiftWatch-2026-10-22.pdf', { type: 'application/pdf' });

describe('sharing PDFs from a phone', () => {
  it('is offered only where the share sheet takes files', () => {
    expect(canShareFiles(undefined, file)).toBe(false);
    expect(canShareFiles({}, file)).toBe(false);
    expect(canShareFiles({ share: async () => undefined }, file)).toBe(false); // text-only share (many desktops)
    expect(canShareFiles({ share: async () => undefined, canShare: () => false }, file)).toBe(false);
    expect(canShareFiles({ share: async () => undefined, canShare: () => { throw new TypeError('x'); } }, file)).toBe(false);
    expect(canShareFiles({ share: async () => undefined, canShare: (d) => !!d.files?.length }, file)).toBe(true);
  });

  it('shares the file with a title and text', async () => {
    const seen: ShareData[] = [];
    const nav: ShareNavigator = { canShare: () => true, share: async (d) => void seen.push(d) };
    expect(await shareFile(nav, file, 'Title', 'Text')).toBe('shared');
    expect(seen[0]).toEqual({ files: [file], title: 'Title', text: 'Text' });
  });

  it('treats closing the share sheet as cancelled, and other failures as "download instead"', async () => {
    const abort: ShareNavigator = { canShare: () => true, share: async () => { throw new DOMException('closed', 'AbortError'); } };
    const denied: ShareNavigator = { canShare: () => true, share: async () => { throw new DOMException('no', 'NotAllowedError'); } };
    expect(await shareFile(abort, file, 't', 'x')).toBe('cancelled');
    expect(await shareFile(denied, file, 't', 'x')).toBe('unavailable');
    expect(await shareFile({}, file, 't', 'x')).toBe('unavailable');
  });
});
