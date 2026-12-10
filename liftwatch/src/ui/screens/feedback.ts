import { BUILD_ID, FEEDBACK_EMAIL } from '../../config';
import { buildFeedback, feedbackMailto } from '../../feedback';
import type { Ctx } from '../app';
import { h } from '../dom';
import { card, field } from '../fields';

/** The screen the user came from, quoted in the feedback. */
let cameFrom = 'setup';

export function openFeedback(ctx: Ctx): void {
  if (ctx.state.screen !== 'feedback') cameFrom = ctx.state.screen;
  ctx.go('feedback');
}

export function feedbackScreen(ctx: Ctx): HTMLElement {
  const doing = h('textarea', { rows: 3, placeholder: 'e.g. Checking Tuesday’s panel lift on my phone' });
  const happened = h('textarea', { rows: 5, placeholder: 'What went wrong, what was confusing, or what would help on site' });
  const name = h('input', { type: 'text', autocomplete: 'name' });
  const status = h('p', { role: 'status', class: 'small' });

  const message = () =>
    buildFeedback(
      { doing: doing.value, happened: happened.value, name: name.value },
      { screen: cameFrom, build: BUILD_ID, userAgent: navigator.userAgent, now: new Date() },
    );
  const ready = () => {
    if (happened.value.trim()) return true;
    status.textContent = 'Write what happened, or what should change, first.';
    happened.focus();
    return false;
  };

  const actions = h('div', { class: 'actions' });
  const mailOk = feedbackMailto(FEEDBACK_EMAIL, 'x', 'x') !== null;
  if (mailOk) {
    actions.append(
      h(
        'button',
        {
          class: 'btn primary',
          type: 'button',
          onclick: () => {
            if (!ready()) return;
            const { subject, body } = message();
            location.href = feedbackMailto(FEEDBACK_EMAIL, subject, body)!;
            status.textContent = 'Your email app should open with the message filled in. Check it and press send.';
          },
        },
        'Email feedback',
      ),
    );
  }
  if (typeof navigator.share === 'function') {
    actions.append(
      h(
        'button',
        {
          class: `btn${mailOk ? '' : ' primary'}`,
          type: 'button',
          onclick: async () => {
            if (!ready()) return;
            const { subject, body } = message();
            try {
              await navigator.share({ title: subject, text: body });
            } catch {
              /* cancelled */
            }
          },
        },
        'Share…',
      ),
    );
  }
  actions.append(
    h(
      'button',
      {
        class: 'btn',
        type: 'button',
        onclick: async () => {
          if (!ready()) return;
          const { subject, body } = message();
          try {
            await navigator.clipboard.writeText(`${subject}\n\n${body}`);
            status.textContent = 'Copied. Paste it into an email or message to the LiftWatch team.';
          } catch {
            status.textContent = 'Could not copy on this device. Select the text in the boxes above and copy it by hand.';
          }
        },
      },
      'Copy text',
    ),
  );

  return h(
    'div',
    null,
    h('button', { class: 'btn small', type: 'button', onclick: () => ctx.go(cameFrom as never) }, '← Back'),
    h('h1', { tabindex: -1 }, 'Send feedback'),
    h(
      'p',
      { class: 'lede' },
      'This is a test version. Tell us what works and what does not. Nothing is sent automatically: you see the message and choose how to send it.',
    ),
    card(
      field('What were you doing?', doing).el,
      field('What happened, or what should change?', happened, 'Required').el,
      field('Your name (optional)', name, 'So we can reply. Leave empty to stay anonymous.').el,
      h(
        'p',
        { class: 'small muted' },
        'The message also includes the app version, the screen you came from, your browser and the time, to help find problems. It does not include your lift plans or records.',
      ),
      actions,
      status,
    ),
  );
}
