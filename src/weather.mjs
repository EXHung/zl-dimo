import { z } from 'zod';
import { setting, setSetting } from './database.mjs';

// Weather for the dashboard background, from Open-Meteo (no key). Only the chosen place's coordinates leave the machine.
// The dashboard keeps the last reading in memory and asks again every 15 minutes, matching the source's own update step.
// The background is the weather kind combined with the time of day: day from 06:00, night from 18:00 (Vietnam time).
export const defaultLocation = { name: 'Trường Vinh, Vinh, Nghệ An', latitude: 18.665, longitude: 105.695 };
export const weatherPrefsKey = 'weather_prefs';
export const weatherPrefsSchema = z.strictObject({ enabled: z.boolean(), motion: z.boolean() });
const locationKey = 'weather_location';
const maxAgeMs = 15 * 60000;

const locationSchema = z.object({ name: z.string().min(1).max(80), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });
export const weatherLocation = db => locationSchema.safeParse(setting(db, locationKey, null)).data ?? defaultLocation;
export const weatherPrefs = db => weatherPrefsSchema.safeParse(setting(db, weatherPrefsKey, null)).data ?? { enabled: true, motion: true };
export const saveWeatherPrefs = (db, prefs) => { setSetting(db, weatherPrefsKey, weatherPrefsSchema.parse(prefs)); return weatherPrefs(db); };

// WMO weather codes in Vietnamese, and the kind of sky each one draws.
const labels = [
  [[0], 'Trời quang'], [[1], 'Ít mây'], [[2], 'Có mây'], [[3], 'Nhiều mây'], [[45, 48], 'Sương mù'],
  [[51, 53, 55, 56, 57], 'Mưa phùn'], [[61, 80], 'Mưa nhẹ'], [[63, 81], 'Mưa vừa'], [[65, 82], 'Mưa to'], [[66, 67], 'Mưa lạnh'],
  [[71, 73, 75, 77, 85, 86], 'Tuyết'], [[95], 'Dông'], [[96, 99], 'Dông kèm mưa đá'],
];
export const weatherLabel = code => labels.find(([codes]) => codes.includes(code))?.[1] ?? 'Không rõ';

export function weatherKind(code) {
  if (code >= 95) return 'storm';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if (code === 45 || code === 48) return 'fog';
  if (code <= 1) return 'clear';
  return 'cloudy';
}

export function vnHour(date = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', hourCycle: 'h23' }).format(date));
}
export const daypart = (date = new Date()) => { const hour = vnHour(date); return hour >= 6 && hour < 18 ? 'day' : 'night'; };

const round = value => Number.isFinite(value) ? Math.round(value) : null;

export function normalizeWeather(raw, location, fetchedAt = new Date().toISOString()) {
  const current = raw?.current;
  if (!current || !Number.isFinite(current.weather_code)) throw new Error('WEATHER_UNAVAILABLE');
  const hourly = raw.hourly ?? {};
  const hours = (hourly.time ?? []).map((time, index) => {
    const code = hourly.weather_code?.[index];
    const at = time + ':00+07:00';
    return { time: at, temperature: round(hourly.temperature_2m?.[index]), code, label: weatherLabel(code), kind: weatherKind(code),
      daypart: daypart(new Date(at)), rainChance: round(hourly.precipitation_probability?.[index]) };
  }).filter(hour => Date.parse(hour.time) > Date.parse(fetchedAt)).slice(0, 5);
  return { available: true, place: location.name, fetchedAt, observedAt: current.time ? current.time + ':00+07:00' : null,
    temperature: round(current.temperature_2m), feelsLike: round(current.apparent_temperature), humidity: round(current.relative_humidity_2m),
    wind: round(current.wind_speed_10m), code: current.weather_code, label: weatherLabel(current.weather_code),
    kind: weatherKind(current.weather_code), hours };
}

export async function fetchOpenMeteo(location, { signal } = {}) {
  const query = new URLSearchParams({ latitude: String(location.latitude), longitude: String(location.longitude),
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m',
    hourly: 'temperature_2m,weather_code,precipitation_probability', forecast_hours: '6', timezone: 'Asia/Ho_Chi_Minh' });
  const response = await fetch('https://api.open-meteo.com/v1/forecast?' + query, { signal, headers: { 'user-agent': 'dimo-dashboard' } });
  if (!response.ok) throw new Error('WEATHER_UNAVAILABLE');
  return response.json();
}

// One reader per dashboard: concurrent pages share a single request, and a failed request keeps the last good reading.
// Without any reading (offline, source down) the kind is null and the page still follows day and night.
export function createWeather(db, { fetchWeather = fetchOpenMeteo } = {}) {
  let last = null;
  let pending = null;
  const state = (reading, error = null) => ({ ...(reading ?? { available: false, kind: null, place: weatherLocation(db).name }),
    daypart: daypart(), stale: !!error, error, prefs: weatherPrefs(db), configured: true });
  return async () => {
    if (!fetchWeather) return { available: false, kind: null, daypart: daypart(), place: weatherLocation(db).name, prefs: weatherPrefs(db),
      error: null, stale: false, configured: false };
    if (last && Date.now() - Date.parse(last.fetchedAt) < maxAgeMs) return state(last);
    if (!pending) {
      pending = (async () => {
        const location = weatherLocation(db);
        try {
          last = normalizeWeather(await fetchWeather(location, { signal: AbortSignal.timeout(8000) }), location);
          return state(last);
        } catch {
          return state(last, 'WEATHER_UNAVAILABLE');
        }
      })();
      pending.finally(() => { pending = null; });
    }
    return pending;
  };
}
