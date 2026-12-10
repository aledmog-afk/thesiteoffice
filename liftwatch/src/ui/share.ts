/** The parts of `navigator` used for sharing, so tests can pass a stand-in. */
export interface ShareNavigator {
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data: ShareData) => boolean;
}

/** True when this device can hand a file to its share sheet (most phones; few desktops). */
export function canShareFiles(nav: ShareNavigator | undefined, file: File): boolean {
  if (!nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return false;
  try {
    return nav.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/**
 * Opens the share sheet with the file (email, WhatsApp, Files, …). Returns 'shared',
 * 'cancelled' when the user closed the sheet, or 'unavailable' so the caller can
 * download the file instead.
 */
export async function shareFile(nav: ShareNavigator | undefined, file: File, title: string, text: string): Promise<'shared' | 'cancelled' | 'unavailable'> {
  if (!canShareFiles(nav, file)) return 'unavailable';
  try {
    await nav!.share!({ files: [file], title, text });
    return 'shared';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return 'cancelled';
    return 'unavailable';
  }
}
