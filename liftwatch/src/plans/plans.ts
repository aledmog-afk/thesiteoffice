import type { LiftChecks } from '../checks/model';
import { roundCoord } from '../data/openMeteo';
import { emptySetup, type LiftSetup } from '../lift/setup';

/**
 * Saved lift plans: set-ups the AP is working on, for several lifts, sites and days.
 * Unlike decision records, plans are working drafts: they can be changed and deleted.
 * They are kept on this device only, like everything else in the pilot.
 */
export interface LiftPlan {
  id: string;
  /** Short name shown in the list, e.g. "Plot 12 wall panels". */
  name: string;
  /** ISO time of the last save. */
  savedAt: string;
  setup: LiftSetup;
  /** The checks draft saved with the plan, if any. */
  checks?: LiftChecks;
}

/** The two calls the plans need from storage, so tests can pass a stand-in. */
export interface KeyValue {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export const PLANS_KEY = 'liftwatch.plans.v1';
/** Enough for a site's lifts for weeks; keeps the device store small. */
export const MAX_PLANS = 100;

export class PlanLimitError extends Error {
  constructor() {
    super(`You can keep up to ${MAX_PLANS} lift plans on this device. Delete old plans to save new ones.`);
    this.name = 'PlanLimitError';
  }
}

/** Plans in the order they are shown: lift date, then name. Unreadable entries are skipped. */
export function listPlans(kv: KeyValue): LiftPlan[] {
  let raw: unknown;
  try {
    raw = JSON.parse(kv.get(PLANS_KEY) ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is LiftPlan => !!p && typeof p === 'object' && typeof p.id === 'string' && !!p.setup && typeof p.setup.liftDate === 'string')
    .map((p) => {
      // Plans saved by an older version gain any set-up fields added since.
      const setup: LiftSetup = { ...emptySetup(p.setup.liftDate), ...p.setup };
      return { ...p, name: typeof p.name === 'string' && p.name.trim() ? p.name : defaultPlanName(setup), setup };
    })
    .sort(byDateThenName);
}

export function byDateThenName(a: LiftPlan, b: LiftPlan): number {
  return a.setup.liftDate.localeCompare(b.setup.liftDate) || a.name.localeCompare(b.name);
}

function write(kv: KeyValue, plans: LiftPlan[]): void {
  kv.set(PLANS_KEY, JSON.stringify(plans));
}

export function getPlan(kv: KeyValue, id: string): LiftPlan | undefined {
  return listPlans(kv).find((p) => p.id === id);
}

/** Adds a plan, or replaces the one with the same id. Returns the saved plan. */
export function savePlan(kv: KeyValue, plan: Omit<LiftPlan, 'savedAt'>, now: Date = new Date()): LiftPlan {
  const plans = listPlans(kv);
  const saved: LiftPlan = { ...structuredClone(plan), name: plan.name.trim() || defaultPlanName(plan.setup), savedAt: now.toISOString() };
  const i = plans.findIndex((p) => p.id === plan.id);
  if (i >= 0) plans[i] = saved;
  else {
    if (plans.length >= MAX_PLANS) throw new PlanLimitError();
    plans.push(saved);
  }
  write(kv, plans);
  return saved;
}

export function deletePlan(kv: KeyValue, id: string): void {
  write(
    kv,
    listPlans(kv).filter((p) => p.id !== id),
  );
}

/** A copy under a new id, named "… (copy)", optionally moved to another lift date. */
export function duplicatePlan(kv: KeyValue, id: string, newId: string, liftDate?: string, now: Date = new Date()): LiftPlan | undefined {
  const plan = getPlan(kv, id);
  if (!plan) return undefined;
  const setup = { ...structuredClone(plan.setup), ...(liftDate ? { liftDate } : {}) };
  return savePlan(kv, { id: newId, name: `${plan.name} (copy)`, setup, checks: plan.checks ? structuredClone(plan.checks) : undefined }, now);
}

/** "W12 · SW1A 1AA" from the main load and the site; falls back to the date. */
export function defaultPlanName(setup: LiftSetup): string {
  const parts = [setup.loadDescription.trim(), setup.site?.postcode ?? setup.site?.label ?? ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : `Lift on ${setup.liftDate}`;
}

/** Where a plan stands for the board: date gone, outside the 7-day forecast, or assessable. */
export type PlanTiming = 'past' | 'beyond-forecast' | 'in-range';

export function planTiming(setup: LiftSetup, today: string, forecastDays = 7): PlanTiming {
  if (setup.liftDate < today) return 'past';
  const last = new Date(`${today}T12:00:00Z`);
  last.setUTCDate(last.getUTCDate() + forecastDays - 1);
  return setup.liftDate > last.toISOString().slice(0, 10) ? 'beyond-forecast' : 'in-range';
}

/** Rounded site key, so plans at the same site share one forecast fetch. */
export function planSiteKey(setup: LiftSetup): string | null {
  return setup.site ? `${roundCoord(setup.site.latitude).toFixed(2)},${roundCoord(setup.site.longitude).toFixed(2)}` : null;
}
