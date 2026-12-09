import type { Forecast } from '../data/openMeteo';
import { AssessmentError, assessLift, type LiftAssessment } from '../lift/assessment';
import { validateSetup } from '../lift/setup';
import { OutsideMethodRangeError, WindInputError } from '../wind';
import { planTiming, type LiftPlan } from './plans';

/** What the plans board shows for one plan. Planning guidance only. */
export type PlanOutlook =
  | { kind: 'past' }
  | { kind: 'beyond-forecast' }
  | { kind: 'incomplete'; missing: number }
  | { kind: 'no-forecast' }
  | { kind: 'error'; message: string }
  | { kind: 'assessed'; assessment: LiftAssessment };

/**
 * The plan's lift day against the forecast for its site, using the same method as
 * the Assessment screen (so the two never disagree).
 */
export function planOutlook(plan: LiftPlan, forecast: Forecast | null, today: string): PlanOutlook {
  const timing = planTiming(plan.setup, today);
  if (timing === 'past') return { kind: 'past' };
  if (timing === 'beyond-forecast') return { kind: 'beyond-forecast' };
  const missing = Object.keys(validateSetup(plan.setup)).length;
  if (missing) return { kind: 'incomplete', missing };
  if (!forecast) return { kind: 'no-forecast' };
  try {
    return { kind: 'assessed', assessment: assessLift(plan.setup, forecast) };
  } catch (err) {
    if (err instanceof AssessmentError || err instanceof WindInputError || err instanceof OutsideMethodRangeError) {
      return { kind: 'error', message: err.message };
    }
    throw err;
  }
}

export const OUTLOOK_TEXT: Readonly<Record<Exclude<PlanOutlook['kind'], 'assessed' | 'incomplete' | 'error'>, string>> = Object.freeze({
  past: 'Lift date has passed. Open the plan and change the date to use it again.',
  'beyond-forecast': 'More than 7 days away: no forecast yet. Check again nearer the day.',
  'no-forecast': 'No forecast for this site yet (no signal, or still loading).',
});
