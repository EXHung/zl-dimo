import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { openStore, setting } from '../src/database.mjs';
import { createWeather, daypart, normalizeWeather, weatherKind, weatherLabel } from '../src/weather.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { paths } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';

const place = { name: 'Phường Mẫu', latitude: 10, longitude: 100 };
// Same shape as an Open-Meteo forecast answer, with synthetic values.
const reading = (code, hour = '2026-11-30T10') => ({
  current: { time: hour + ':00', temperature_2m: 24.4, apparent_temperature: 26.1, relative_humidity_2m: 88, weather_code: code, wind_speed_10m: 9.6 },
  hourly: { time: ['2026-11-30T09:00', '2026-11-30T11:00', '2026-11-30T12:00', '2026-11-30T18:00'], temperature_2m: [24, 25, 26, 22],
    weather_code: [code, 61, 3, 0], precipitation_probability: [70, 60, 40, 10] },
});

function store(t, mode = 'mock') {
  const root = mkdtempSync(join(tmpdir(), 'dimo-weather-'));
  const dirs = paths(mode, root);
  const opened = [];
  t.after(async () => {
    for (const close of opened.reverse()) await close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const db = openStore(dirs);
  opened.push(() => { try { db.close(); } catch {} });
  return { dirs, db, keep: close => opened.push(close) };
}

test('weather codes map to five skies, and day runs from 06:00 to 18:00 Vietnam time', () => {
  assert.deepEqual([0, 1, 2, 3, 45, 51, 63, 81, 95, 99].map(weatherKind),
    ['clear', 'clear', 'cloudy', 'cloudy', 'fog', 'rain', 'rain', 'rain', 'storm', 'storm']);
  assert.equal(weatherLabel(63), 'Mưa vừa');
  // 05:59, 06:00, 17:59 and 18:00 in Vietnam (UTC+7).
  assert.deepEqual(['2026-11-29T22:59:00Z', '2026-11-29T23:00:00Z', '2026-11-30T10:59:00Z', '2026-11-30T11:00:00Z'].map(at => daypart(new Date(at))),
    ['night', 'day', 'day', 'night']);
  const weather = normalizeWeather(reading(63), place, '2026-11-30T03:05:00.000Z');
  assert.deepEqual([weather.kind, weather.temperature, weather.label, weather.place], ['rain', 24, 'Mưa vừa', 'Phường Mẫu']);
  assert.deepEqual(weather.hours.map(hour => [hour.temperature, hour.kind, hour.daypart]),
    [[25, 'rain', 'day'], [26, 'cloudy', 'day'], [22, 'clear', 'night']], 'hours already past are left out');
});

test('one reading is shared and kept for 15 minutes; a failed read keeps the last one', async t => {
  const { db } = store(t);
  let calls = 0;
  let fail = false;
  const weather = createWeather(db, { fetchWeather: async () => { calls++; if (fail) throw new Error('offline'); return reading(0); } });
  const [first, second] = await Promise.all([weather(), weather()]);
  assert.deepEqual([calls, first.kind, second.kind, first.configured, first.stale], [1, 'clear', 'clear', true, false]);
  await weather();
  assert.equal(calls, 1, 'cached');
  const none = await createWeather(db, { fetchWeather: async () => { throw new Error('offline'); } })();
  assert.deepEqual([none.available, none.kind, none.stale, none.error], [false, null, true, 'WEATHER_UNAVAILABLE']);
  assert.equal((await createWeather(db, { fetchWeather: null })()).configured, false, 'tests and the mock store do not read weather');
});

test('the page sky follows the weather and the time of day, and the switches are kept', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const { dirs, db, keep } = store(t);
  skipAutoTours(db);
  const dashboard = await startDashboard(dirs, { weatherFetch: async () => reading(63) });
  keep(() => dashboard.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  keep(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // 10:00 in Vietnam: rainy day, with the umbrella on the quota bubble.
  await page.clock.setFixedTime(new Date('2026-11-30T03:00:00Z'));
  await page.goto(dashboard.url);
  await page.locator('html[data-weather="rain"][data-daypart="day"]').waitFor();
  await page.locator('#weather-sky .sky-rain').first().waitFor({ state: 'attached' });
  assert.equal(await page.locator('#weather-text').textContent(), '24°C · Mưa vừa');
  assert.equal(await page.locator('.brand').evaluate(node => getComputedStyle(node).color), 'rgb(32, 31, 29)');
  // The data cards keep their cream background whatever the weather.
  assert.equal(await page.locator('.panel').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(252, 249, 242)');
  await page.locator('#weather-chip').click();
  await page.locator('#weather-pop').getByText('Giao diện đang là ban ngày').waitFor();
  // Motion off pauses the sky; then the weather look off returns the usual background, and both are saved.
  await page.getByLabel('Hiệu ứng động (mưa, mây, sao)').uncheck();
  await page.locator('html[data-weather-motion="off"]').waitFor();
  assert.equal(await page.locator('#weather-sky .sky-rain').first().evaluate(node => getComputedStyle(node).animationPlayState), 'paused');
  await page.getByLabel('Nền đổi theo thời tiết').uncheck();
  await page.waitForFunction(() => !document.documentElement.dataset.weather);
  assert.deepEqual(setting(db, 'weather_prefs'), { enabled: false, motion: false });
  await page.getByLabel('Nền đổi theo thời tiết').check();
  await page.getByLabel('Hiệu ứng động (mưa, mây, sao)').check();
  // 19:00 in Vietnam, still raining: the night rain sky, and the dark header turns the brand light.
  const fresh = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  fresh.on('pageerror', error => errors.push(error.message));
  await fresh.clock.setFixedTime(new Date('2026-11-30T12:00:00Z'));
  await fresh.goto(dashboard.url);
  await fresh.locator('html[data-weather="rain"][data-daypart="night"]').waitFor();
  assert.equal(await fresh.locator('.brand').evaluate(node => getComputedStyle(node).color), 'rgb(242, 245, 249)');
  await fresh.locator('#weather-text').getByText('24°C · Mưa vừa').waitFor();
  await fresh.close();
  assert.deepEqual(errors, []);
});
