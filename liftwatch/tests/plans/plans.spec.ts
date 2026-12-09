import { describe, expect, it } from 'vitest';
import { emptyChecks } from '../../src/checks/model';
import { buildFeedback, feedbackMailto } from '../../src/feedback';
import { OUTLOOK_TEXT, planOutlook } from '../../src/plans/board';
import {
  defaultPlanName,
  deletePlan,
  duplicatePlan,
  getPlan,
  listPlans,
  MAX_PLANS,
  PLANS_KEY,
  PlanLimitError,
  planSiteKey,
  planTiming,
  savePlan,
  type KeyValue,
} from '../../src/plans/plans';
import { emptySetup } from '../../src/lift/setup';
import { forecast, panelSetup } from '../lift/helpers';

function memory(): KeyValue & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v) };
}
const now = new Date('2026-10-21T09:00:00Z');

describe('lift plans', () => {
  it('saves, lists by lift date, updates in place and deletes', () => {
    const kv = memory();
    savePlan(kv, { id: 'b', name: 'Tuesday gables', setup: panelSetup({ liftDate: '2026-10-23' }) }, now);
    savePlan(kv, { id: 'a', name: 'Monday walls', setup: panelSetup({ liftDate: '2026-10-22' }) }, now);
    expect(listPlans(kv).map((p) => p.id)).toEqual(['a', 'b']);
    savePlan(kv, { id: 'a', name: 'Monday walls v2', setup: panelSetup({ liftDate: '2026-10-22', heightM: 40 }) }, now);
    expect(listPlans(kv)).toHaveLength(2);
    expect(getPlan(kv, 'a')).toMatchObject({ name: 'Monday walls v2', savedAt: now.toISOString(), setup: { heightM: 40 } });
    deletePlan(kv, 'a');
    expect(listPlans(kv).map((p) => p.id)).toEqual(['b']);
  });

  it('keeps the checks draft with the plan, as a copy', () => {
    const kv = memory();
    const checks = emptyChecks();
    checks.crew.push({ name: 'B. Slinger', role: 'Slinger / signaller', signedAt: '2026-10-22T07:00:00Z' });
    const setup = panelSetup();
    savePlan(kv, { id: 'a', name: 'x', setup, checks }, now);
    checks.crew.length = 0;
    setup.heightM = 99;
    expect(getPlan(kv, 'a')!.checks!.crew).toHaveLength(1);
    expect(getPlan(kv, 'a')!.setup.heightM).toBe(30);
  });

  it('names a plan from the main load and site when no name is given', () => {
    const kv = memory();
    expect(savePlan(kv, { id: 'a', name: '  ', setup: panelSetup() }, now).name).toBe('Wall panel W12 · SW1A 1AA');
    expect(defaultPlanName(emptySetup('2026-10-22'))).toBe('Lift on 2026-10-22');
  });

  it('copies a plan to another day under a new id', () => {
    const kv = memory();
    savePlan(kv, { id: 'a', name: 'Walls', setup: panelSetup({ liftDate: '2026-10-22' }), checks: emptyChecks() }, now);
    const copy = duplicatePlan(kv, 'a', 'c', '2026-10-23', now)!;
    expect(copy).toMatchObject({ id: 'c', name: 'Walls (copy)', setup: { liftDate: '2026-10-23' } });
    expect(getPlan(kv, 'a')!.setup.liftDate).toBe('2026-10-22');
    expect(duplicatePlan(kv, 'missing', 'd')).toBeUndefined();
  });

  it('caps the number of plans, but still lets an existing plan be updated', () => {
    const kv = memory();
    const plans = Array.from({ length: MAX_PLANS }, (_, i) => ({ id: `p${i}`, name: `P${i}`, savedAt: now.toISOString(), setup: panelSetup() }));
    kv.set(PLANS_KEY, JSON.stringify(plans));
    expect(() => savePlan(kv, { id: 'new', name: 'one too many', setup: panelSetup() }, now)).toThrow(PlanLimitError);
    expect(() => savePlan(kv, { id: 'p0', name: 'update', setup: panelSetup() }, now)).not.toThrow();
  });

  it('ignores damaged storage instead of failing', () => {
    const kv = memory();
    kv.set(PLANS_KEY, '{not json');
    expect(listPlans(kv)).toEqual([]);
    kv.set(PLANS_KEY, JSON.stringify([{ id: 'ok', name: '', savedAt: '', setup: { liftDate: '2026-10-22' } }, { nope: true }, null]));
    const [p] = listPlans(kv);
    expect(listPlans(kv)).toHaveLength(1);
    expect(p.setup.extraLoads).toEqual([]); // older plans gain new set-up fields
    expect(p.name).toBe('Lift on 2026-10-22');
  });

  it('reports a failed write instead of losing the plan', () => {
    const kv: KeyValue = { get: () => null, set: () => { throw new Error('Could not save on this device'); } };
    expect(() => savePlan(kv, { id: 'a', name: 'x', setup: panelSetup() }, now)).toThrow(/Could not save/);
  });

  it('works out timing and the shared site key', () => {
    expect(planTiming(panelSetup({ liftDate: '2026-10-20' }), '2026-10-21')).toBe('past');
    expect(planTiming(panelSetup({ liftDate: '2026-10-27' }), '2026-10-21')).toBe('in-range');
    expect(planTiming(panelSetup({ liftDate: '2026-10-28' }), '2026-10-21')).toBe('beyond-forecast');
    expect(planSiteKey(panelSetup())).toBe('51.50,-0.14');
    expect(planSiteKey(emptySetup('2026-10-22'))).toBeNull();
  });
});

describe('plans board', () => {
  const plan = (patch = {}) => ({ id: 'a', name: 'Walls', savedAt: now.toISOString(), setup: panelSetup(patch) });

  it('assesses an in-range plan with the same method as the Assessment screen', () => {
    const o = planOutlook(plan(), forecast(() => 3), '2026-10-21');
    expect(o.kind).toBe('assessed');
    if (o.kind === 'assessed') {
      expect(o.assessment.liftDate).toBe('2026-10-22');
      expect(o.assessment.overallStatus).toBe('within');
    }
  });

  it('explains plans it cannot assess', () => {
    expect(planOutlook(plan({ liftDate: '2026-10-20' }), forecast(), '2026-10-21')).toEqual({ kind: 'past' });
    expect(planOutlook(plan({ liftDate: '2026-11-20' }), forecast(), '2026-10-21')).toEqual({ kind: 'beyond-forecast' });
    expect(planOutlook(plan({ heightM: null, chartLimitSource: '' }), forecast(), '2026-10-21')).toEqual({ kind: 'incomplete', missing: 2 });
    expect(planOutlook(plan(), null, '2026-10-21')).toEqual({ kind: 'no-forecast' });
    const o = planOutlook(plan({ liftDate: '2026-10-25' }), forecast(), '2026-10-21');
    expect(o.kind).toBe('error'); // the 2-day fixture forecast does not reach that date
    expect(OUTLOOK_TEXT.past).toMatch(/passed/);
  });
});

describe('feedback', () => {
  const ctx = { screen: 'assessment', build: 'abc1234', userAgent: 'TestBrowser/1.0', now };

  it('builds a message with the context needed to find a problem, and no plans or records', () => {
    const { subject, body } = buildFeedback({ doing: 'Checking a lift', happened: 'The chart was hard to read\nmore detail', name: 'A. Person' }, ctx);
    expect(subject).toBe('LiftWatch feedback: The chart was hard to read');
    expect(body).toContain('What I was doing:\nChecking a lift');
    expect(body).toContain('The chart was hard to read\nmore detail');
    expect(body).toContain('From: A. Person');
    expect(body).toMatch(/LiftWatch abc1234, method LW-M1\.\d, screen: assessment/);
    expect(body).toContain('TestBrowser/1.0');
    expect(body).toContain('Test version');
  });

  it('leaves out the name when none is given', () => {
    expect(buildFeedback({ doing: '', happened: 'x', name: ' ' }, ctx).body).not.toContain('From:');
  });

  it('makes a mailto link only for a valid address', () => {
    expect(feedbackMailto('', 's', 'b')).toBeNull();
    expect(feedbackMailto('not an address', 's', 'b')).toBeNull();
    expect(feedbackMailto('team@example.com', 'Hi there', 'a&b\nc')).toBe('mailto:team@example.com?subject=Hi%20there&body=a%26b%0Ac');
  });
});
