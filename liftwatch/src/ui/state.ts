import { emptyChecks, type LiftChecks } from '../checks/model';
import { roundCoord, type Forecast } from '../data/openMeteo';
import { AssessmentError, assessLift, type LiftAssessment } from '../lift/assessment';
import { emptySetup, validateSetup, type LiftSetup } from '../lift/setup';
import type { RecordStore } from '../storage/types';
import { OutsideMethodRangeError, WindInputError } from '../wind';
import type { LiftPlan } from '../plans/plans';
import type { PersistState } from '../storage/persistence';
import { safeStorage } from './dom';
import { ukToday } from './format';

export type Screen = 'setup' | 'assessment' | 'checks' | 'decision' | 'records' | 'plans' | 'feedback';

export interface AppState {
  screen: Screen;
  setup: LiftSetup;
  /** Checks screen draft, kept on the device until saved with a record. */
  checks: LiftChecks;
  forecast: Forecast | null;
  /** Rounded site the forecast is for, so a changed site triggers a new fetch. */
  forecastKey: string | null;
  forecastError: string | null;
  /** True when the forecast shown is the saved copy because the live fetch failed. */
  forecastOffline: boolean;
  loading: boolean;
  assessment: LiftAssessment | null;
  assessmentError: string | null;
  /** Hour picked on the chart, "YYYY-MM-DDTHH:MM". */
  selectedHour: string | null;
  /** Record open on the records screen. */
  viewingRecordId: string | null;
  /** Showing the wind log of the record being viewed. */
  viewingLog: boolean;
  store: RecordStore;
  storePersistent: boolean;
  /** Answer to navigator.storage.persist(), shown on the Records screen. */
  persistState: PersistState;
  /** The saved lift plan the set-up came from, if any, so "Save plan" updates it. */
  currentPlanId: string | null;
  /** Forecasts fetched for the plans board this session, by rounded site. */
  planForecasts: Map<string, PlanForecast>;
}

/** A site's forecast for the plans board: live, the offline copy, loading, or failed. */
export type PlanForecast =
  | { state: 'loading' }
  | { state: 'ok'; forecast: Forecast; offline: boolean }
  | { state: 'error'; message: string };

const SETUP_KEY = 'liftwatch.setup.v1';
const CHECKS_KEY = 'liftwatch.checks.v1';
const CURRENT_PLAN_KEY = 'liftwatch.currentPlan.v1';

function loadChecks(): LiftChecks {
  try {
    return { ...emptyChecks(), ...(JSON.parse(safeStorage.get(CHECKS_KEY) ?? '{}') as Partial<LiftChecks>) };
  } catch {
    return emptyChecks();
  }
}

export function saveChecks(checks: LiftChecks): void {
  safeStorage.set(CHECKS_KEY, JSON.stringify(checks));
}

function loadSetup(): LiftSetup {
  const today = ukToday();
  const fresh = emptySetup(today);
  const raw = safeStorage.get(SETUP_KEY);
  if (!raw) return fresh;
  try {
    const saved = { ...fresh, ...(JSON.parse(raw) as Partial<LiftSetup>) };
    // A lift date in the past is never useful: start from today.
    if (saved.liftDate < today) saved.liftDate = today;
    return saved;
  } catch {
    return fresh;
  }
}

export function saveSetup(setup: LiftSetup): void {
  safeStorage.set(SETUP_KEY, JSON.stringify(setup));
}

export function createState(store: RecordStore, persistent: boolean): AppState {
  return {
    screen: 'setup',
    setup: loadSetup(),
    checks: loadChecks(),
    forecast: null,
    forecastKey: null,
    forecastError: null,
    forecastOffline: false,
    loading: false,
    assessment: null,
    assessmentError: null,
    selectedHour: null,
    viewingRecordId: null,
    viewingLog: false,
    store,
    storePersistent: persistent,
    persistState: 'pending',
    currentPlanId: safeStorage.get(CURRENT_PLAN_KEY),
    planForecasts: new Map(),
  };
}

/** Remembers (or forgets, with null) which saved plan the set-up belongs to. */
export function setCurrentPlan(state: AppState, id: string | null): void {
  state.currentPlanId = id;
  if (id) safeStorage.set(CURRENT_PLAN_KEY, id);
  else safeStorage.remove(CURRENT_PLAN_KEY);
}

/**
 * Loads a saved plan into the set-up and checks drafts. A plan whose date has passed
 * starts from today, as a draft does. The forecast is fetched again for the new site.
 */
export function openPlan(state: AppState, plan: LiftPlan): void {
  const today = ukToday();
  state.setup = { ...emptySetup(today), ...structuredClone(plan.setup) };
  if (state.setup.liftDate < today) state.setup.liftDate = today;
  state.checks = { ...emptyChecks(), ...(plan.checks ? structuredClone(plan.checks) : {}) };
  saveSetup(state.setup);
  saveChecks(state.checks);
  setCurrentPlan(state, plan.id);
  state.assessment = null;
  state.assessmentError = null;
  state.selectedHour = null;
  recompute(state);
}

export function setupReady(setup: LiftSetup): boolean {
  return Object.keys(validateSetup(setup)).length === 0;
}

export function siteKey(setup: LiftSetup): string | null {
  return setup.site ? `${roundCoord(setup.site.latitude).toFixed(2)},${roundCoord(setup.site.longitude).toFixed(2)}` : null;
}

/** Re-runs the method on the current set-up and forecast. */
export function recompute(state: AppState): void {
  state.assessment = null;
  state.assessmentError = null;
  if (!state.forecast || !setupReady(state.setup)) return;
  try {
    state.assessment = assessLift(state.setup, state.forecast);
  } catch (err) {
    if (err instanceof AssessmentError || err instanceof WindInputError || err instanceof OutsideMethodRangeError) {
      state.assessmentError = err.message;
    } else {
      throw err;
    }
  }
}
