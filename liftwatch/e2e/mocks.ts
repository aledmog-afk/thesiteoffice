import type { Locator, Page } from '@playwright/test';

const parts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const local = (ms: number) => {
  const p = Object.fromEntries(parts.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const localToMs = (l: string) => {
  const u = Date.parse(`${l}:00Z`);
  return [u - 3_600_000, u].find((ms) => local(ms) === l) ?? u;
};

export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());

/**
 * A 7-day Open-Meteo response (timeformat=unixtime) from UK midnight today. Gusts at
 * 10 m are `calm` all day, or peak in the middle of the day when `windy`.
 */
export function openMeteo(windy: boolean) {
  const t0 = today();
  const dates = Array.from({ length: 7 }, (_, d) => {
    const dt = new Date(`${t0}T12:00:00Z`);
    dt.setUTCDate(dt.getUTCDate() + d);
    return dt.toISOString().slice(0, 10);
  });
  const time: number[] = [];
  const gust: number[] = [];
  for (let ms = localToMs(`${t0}T00:00`); ms <= localToMs(`${dates[6]}T23:00`) + 3_600_000; ms += 3_600_000) {
    const h = Number(local(ms).slice(11, 13));
    time.push(ms / 1000);
    gust.push(windy && h >= 10 && h <= 14 ? 9 : 2.5);
  }
  const fill = (v: number) => time.map(() => v);
  return {
    latitude: 53.48,
    longitude: -2.24,
    elevation: 44,
    timezone: 'Europe/London',
    hourly_units: { time: 'unixtime', wind_speed_10m: 'm/s', wind_gusts_10m: 'm/s', wind_speed_80m: 'm/s', wind_speed_120m: 'm/s' },
    hourly: {
      time,
      wind_gusts_10m: gust,
      wind_speed_10m: gust.map((g) => g * 0.6),
      wind_direction_10m: fill(225),
      wind_speed_80m: gust.map((g) => g * 0.8),
      wind_speed_120m: gust.map((g) => g * 0.9),
      cape: fill(0),
      precipitation_probability: fill(10),
      visibility: fill(24_000),
      temperature_2m: fill(9),
    },
    daily: {
      time: dates.map((d) => localToMs(`${d}T00:00`) / 1000),
      sunrise: dates.map((d) => localToMs(`${d}T07:40`) / 1000),
      sunset: dates.map((d) => localToMs(`${d}T16:50`) / 1000),
    },
  };
}

/** Answers postcodes.io and Open-Meteo; counts forecast requests. */
export async function mockNetwork(page: Page, opts: { windy?: boolean } = {}): Promise<{ forecastCalls: () => number }> {
  let calls = 0;
  await page.route('https://api.postcodes.io/**', (r) =>
    r.fulfill({ json: { status: 200, result: { postcode: 'M1 1AE', latitude: 53.4808, longitude: -2.2426, admin_district: 'Manchester' } } }),
  );
  await page.route('https://api.open-meteo.com/**', (r) => {
    calls += 1;
    return r.fulfill({ json: openMeteo(opts.windy ?? false) });
  });
  return { forecastCalls: () => calls };
}

/** Fills a complete set-up for a 3.6 × 2.4 m, 1300 kg wall panel at 30 m. */
export async function fillSetup(page: Page): Promise<void> {
  await page.goto('/');
  await page.fill('#pc', 'm11ae');
  await page.getByRole('button', { name: 'Find' }).click();
  await page.getByText('M1 1AE, Manchester').waitFor();
  await page.locator('textarea').first().fill('Liebherr LTM 1090-4.2');
  await page.getByLabel('In-service wind limit', { exact: false }).fill('17');
  await page.getByLabel('Where this figure came from', { exact: false }).fill('Lift plan LP-014 / LTM 1090 load chart');
  await page.getByText('3-second gust').click();
  await page.getByLabel('Boom / jib head height', { exact: false }).fill('30');
  await page.getByLabel('Load reference').fill('W01');
  await page.getByLabel('Length (m)', { exact: true }).fill('3.6');
  await page.getByLabel('Height (m)', { exact: true }).fill('2.4');
  await page.getByLabel('Load mass (kg)').fill('1300');
}

/** A bottom tab, by its label ("Set-up", "Records", ...). Its text also holds the step number. */
export function navTab(page: Page, label: string): Locator {
  return page.locator('nav.tabs').getByRole('button', { name: new RegExp(`${label.replace('-', '\\-')}$`) });
}
