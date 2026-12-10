import { ForecastFetchError, fetchForecast } from '../../data/forecast';
import { loadCachedForecast, saveForecast } from '../../data/forecastCache';
import { ForecastFormatError } from '../../data/openMeteo';
import { OUTLOOK_TEXT, planOutlook, type PlanOutlook } from '../../plans/board';
import { deletePlan, duplicatePlan, listPlans, planSiteKey, type LiftPlan } from '../../plans/plans';
import type { Ctx } from '../app';
import { h } from '../dom';
import { savedStorage } from '../dom';
import { card } from '../fields';
import { addDays, hourLabel, instant, longDate, pct, shortDate, ukToday } from '../format';
import { openPlan, setCurrentPlan, type PlanForecast } from '../state';
import { statusPill } from './assessment';

/** Fetches each site's forecast once per session; falls back to the offline copy. */
async function loadSiteForecast(ctx: Ctx, key: string, plan: LiftPlan): Promise<void> {
  const { state } = ctx;
  const site = plan.setup.site!;
  state.planForecasts.set(key, { state: 'loading' });
  let result: PlanForecast;
  try {
    const forecast = await fetchForecast(site.latitude, site.longitude);
    saveForecast(key, forecast);
    result = { state: 'ok', forecast, offline: false };
  } catch (err) {
    const saved = loadCachedForecast(key);
    result = saved
      ? { state: 'ok', forecast: saved, offline: true }
      : { state: 'error', message: err instanceof ForecastFetchError || err instanceof ForecastFormatError ? err.message : 'The forecast could not be loaded.' };
  }
  state.planForecasts.set(key, result);
  if (state.screen === 'plans') ctx.rerender();
}

function outlookLine(o: PlanOutlook, f: PlanForecast | undefined): HTMLElement {
  switch (o.kind) {
    case 'assessed': {
      const a = o.assessment;
      const w = a.worst;
      return h(
        'div',
        null,
        h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center' }, statusPill(a.overallStatus), w ? h('span', { class: 'small' }, `${pct(w.percentOfLimit, w.status)} of the permitted speed`) : null),
        h(
          'div',
          { class: 'small muted' },
          `Worst hour in the window: ${w ? hourLabel(w) : '–'}. Governing load: ${a.governingRef}.`,
          f?.state === 'ok' ? ` Forecast fetched ${instant(f.forecast.fetchedAt)}${f.offline ? ' (offline copy)' : ''}.` : '',
        ),
      );
    }
    case 'incomplete':
      return h('div', { class: 'small muted' }, `Set-up not finished: ${o.missing} item${o.missing === 1 ? '' : 's'} to fill in.`);
    case 'error':
      return h('div', { class: 'small muted' }, o.message);
    case 'no-forecast':
      if (f?.state === 'loading') return h('div', { class: 'small muted', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), ' Checking the forecast…');
      if (f?.state === 'error') return h('div', { class: 'small muted' }, `No forecast: ${f.message}`);
      return h('div', { class: 'small muted' }, OUTLOOK_TEXT['no-forecast']);
    default:
      return h('div', { class: 'small muted' }, OUTLOOK_TEXT[o.kind]);
  }
}

export function plansScreen(ctx: Ctx): HTMLElement {
  const { state } = ctx;
  const today = ukToday();
  const msg = h('p', { role: 'status', class: 'small' });
  const plans = listPlans(savedStorage);

  // One forecast fetch per site, for plans inside the 7-day forecast.
  for (const p of plans) {
    const key = planSiteKey(p.setup);
    if (!key || state.planForecasts.has(key)) continue;
    if (planOutlook(p, null, today).kind !== 'no-forecast') continue;
    void loadSiteForecast(ctx, key, p);
  }

  const act = (fn: () => void) => () => {
    try {
      fn();
      ctx.rerender();
    } catch (err) {
      msg.textContent = err instanceof Error ? err.message : String(err);
    }
  };

  const item = (p: LiftPlan): HTMLElement => {
    const key = planSiteKey(p.setup);
    const f = key ? state.planForecasts.get(key) : undefined;
    const o = planOutlook(p, f?.state === 'ok' ? f.forecast : null, today);
    const isCurrent = state.currentPlanId === p.id;
    return h(
      'li',
      null,
      h('div', { style: 'display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap' }, h('strong', null, p.name), isCurrent ? h('span', { class: 'tag' }, 'Open in set-up') : null),
      h('div', null, `${longDate(p.setup.liftDate)} · ${p.setup.site?.label ?? 'No site yet'}`),
      outlookLine(o, f),
      h('div', { class: 'meta' }, `Saved ${instant(p.savedAt)}`),
      h(
        'div',
        { class: 'actions' },
        h(
          'button',
          {
            class: 'btn small primary',
            type: 'button',
            onclick: () => {
              if (!isCurrent && state.setup.site && !confirm(`Open "${p.name}"? The set-up you are working on will be replaced. Save it as a plan first if you want to keep it.`)) return;
              openPlan(state, p);
              ctx.go('setup');
            },
          },
          'Open',
        ),
        h(
          'button',
          {
            class: 'btn small',
            type: 'button',
            onclick: act(() => {
              const next = p.setup.liftDate < today ? today : addDays(p.setup.liftDate, 1);
              const copy = duplicatePlan(savedStorage, p.id, crypto.randomUUID(), next);
              msg.textContent = copy ? `Copied as "${copy.name}" for ${shortDate(next)}.` : '';
            }),
          },
          'Copy to next day',
        ),
        h(
          'button',
          {
            class: 'btn small',
            type: 'button',
            onclick: act(() => {
              if (!confirm(`Delete the plan "${p.name}"? Saved decision records are not affected.`)) return;
              deletePlan(savedStorage, p.id);
              if (isCurrent) setCurrentPlan(state, null);
            }),
          },
          'Delete',
        ),
      ),
    );
  };

  const upcoming = plans.filter((p) => p.setup.liftDate >= today);
  const past = plans.filter((p) => p.setup.liftDate < today);

  return h(
    'div',
    null,
    h('button', { class: 'btn small', type: 'button', onclick: () => ctx.go('setup') }, '← Back to set-up'),
    h('h1', { tabindex: -1 }, 'Lift plans'),
    h(
      'p',
      { class: 'lede' },
      'Your saved lift plans, soonest first, each checked against the forecast for its site. ',
      h('span', { class: 'tag' }, 'Planning guidance only'),
    ),
    h('p', { class: 'small muted' }, 'Plans are working drafts kept on this device: you can change or delete them. A decision is only recorded on the Decision screen.'),
    msg,
    plans.length === 0
      ? card(h('p', { class: 'muted' }, 'No saved plans yet. On the Set-up screen, fill in a lift and tap "Save as a plan".'))
      : null,
    upcoming.length ? card(h('h2', null, `Upcoming (${upcoming.length})`), h('ul', { class: 'records' }, upcoming.map(item))) : null,
    past.length ? card(h('h2', null, `Date passed (${past.length})`), h('ul', { class: 'records' }, past.map(item))) : null,
    plans.length
      ? h(
          'button',
          {
            class: 'btn',
            type: 'button',
            onclick: () => {
              state.planForecasts.clear();
              ctx.rerender();
            },
          },
          '↻ Refresh forecasts',
        )
      : null,
  );
}
