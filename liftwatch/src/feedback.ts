import { APP_NAME, TEST_VERSION_NOTICE } from './config';
import { METHOD_VERSION } from './wind';

export interface FeedbackInput {
  doing: string;
  happened: string;
  /** Optional, so a reply can be sent. */
  name: string;
}

export interface FeedbackContext {
  screen: string;
  /** Build identifier, e.g. the commit or date the app was built from. */
  build: string;
  userAgent: string;
  now: Date;
}

/** Subject and body for a feedback message. Nothing is sent: the user chooses to email, copy or share it. */
export function buildFeedback(input: FeedbackInput, ctx: FeedbackContext): { subject: string; body: string } {
  const first = input.happened.trim().split(/\r?\n/)[0].slice(0, 60);
  const subject = `${APP_NAME} feedback${first ? `: ${first}` : ''}`;
  const body = [
    'What I was doing:',
    input.doing.trim() || '-',
    '',
    'What happened, or what should change:',
    input.happened.trim() || '-',
    '',
    input.name.trim() ? `From: ${input.name.trim()}` : null,
    '---',
    `${APP_NAME} ${ctx.build}, method ${METHOD_VERSION}, screen: ${ctx.screen}`,
    `Sent from: ${ctx.userAgent}`,
    `Time: ${ctx.now.toISOString()}`,
    TEST_VERSION_NOTICE,
  ]
    .filter((l) => l !== null)
    .join('\n');
  return { subject, body };
}

/** mailto: link, or null when no feedback address is configured. */
export function feedbackMailto(to: string, subject: string, body: string): string | null {
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(to)) return null;
  return `mailto:${encodeURIComponent(to).replace('%40', '@')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
