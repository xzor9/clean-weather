const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

// Exercise the exact JS served by Pages. Skip mounting the React tree.
const app = {
  URLSearchParams, AbortController, setTimeout, clearTimeout,
  React: { createContext: () => ({}), createElement: () => null },
  ReactDOM: { createRoot: () => ({ render() {} }) },
  document: { getElementById() {} },
};
vm.runInNewContext(readFileSync(require.resolve("../app.js"), "utf8"), app);

const forecast = {
  current: { time: "2026-12-11T18:45", temperature_2m: 0, is_day: 0, weather_code: 0 },
  hourly: {
    time: ["2026-12-11T17:00", "2026-12-11T18:00", "2026-12-11T19:00", "2026-12-12T00:00"],
    temperature_2m: [3, 1, -1, -2],
    weather_code: [66, 73, 67, 56],
    snowfall: [0, 0.7, 0, 0],
    precipitation: [0, 1, 0.3, 0],
    precipitation_probability: [30, 90, 65, 20],
  },
  daily: { time: ["2026-12-11", "2026-12-12"] },
};

test("Now uses the live reading, icon and units, not the prior hour", () => {
  const [now, next] = app.hourlyPoints(forecast, 1, true, "metric", "en");
  assert.equal(now.temp, 0);
  assert.equal(now.icon, "moon");
  assert.equal(now.sublabels.length, 0);
  assert.equal(next.temp, -1);
  assert.equal(next.condition, "Freezing rain");
  assert.equal(app.hourlyPoints(forecast, 1, true, "imperial", "fr")[0].temp, 32);
  assert.equal(app.nextHourSelection(0, 2, 0), null);
});

test("midnight remains selectable for a future date", () => {
  const [midnight] = app.hourlyPoints(forecast, 3, false, "metric", "fr");
  assert.equal(midnight.temp, -2);
  assert.equal(midnight.label, "0 h");
  assert.equal(app.nextHourSelection(1, null, 0), 0);
  assert.equal(app.nextHourSelection(1, 0, 0), null);
});

test("freezing precipitation uses the next applicable local hour or current conditions", () => {
  assert.equal(app.freezingForecast(forecast, 0, "fr").join(" "), "Pluie verglaçante 19 h");
  assert.equal(app.freezingForecast(forecast, 1, "en").join(" "), "Freezing drizzle 12 AM");
  const current = { ...forecast.current, time: "2026-12-11T20:00" };
  assert.equal(app.freezingForecast({ ...forecast, current }, 0, "en"), null);
  current.weather_code = 56;
  assert.equal(app.freezingForecast({ ...forecast, current }, 0, "en").join(" "), "Freezing drizzle Now");
});

test("snow and liquid precipitation use separate amounts and units", () => {
  assert.equal(app.fmtSnow(2.54, "imperial", "en"), "1 in");
  assert.equal(app.fmtSnow(2.54, "imperial", "fr"), "1 po");
  assert.equal(app.fmtSnow(0.7, "metric", "fr"), "0,7 cm");
  assert.equal(app.fmtSnow(0.01, "metric", "en"), "<0.1 cm");
  assert.equal(app.fmtSnow(null, "metric", "en"), null);
  assert.equal(app.precipitationSublabels(60, 2, "metric", "1.4 cm").join(" "), "60% ❄︎ 1.4 cm");
  assert.equal(app.precipitationSublabels(60, 2, "metric").join(" "), "60% 2 mm");
});

test("French precipitation uses the same local units as snowfall", () => {
  assert.equal(app.fmtPrecip(3, "imperial", "fr"), "0,1 po");
  assert.equal(app.fmtPrecip(0.1, "imperial", "en"), "<0.01 in");
  assert.equal(app.precipitationSublabels(50, 0.3, "metric", null, "fr").join(" "), "50% 0,3 mm");
});

test("failed alert refreshes keep only this place's unexpired alerts", () => {
  const expired = { properties: { expiration_datetime: "2026-12-11T18:00:00Z" } };
  const active = { properties: { event_end_datetime: "2026-12-12T12:00:00Z" } };
  const previous = { key: "A", items: [expired, active] };
  const failed = app.failedAlertUpdate(previous, "A");
  assert.equal(failed.failed, true);
  assert.deepEqual(app.activeAlerts(failed.items, Date.parse("2026-12-11T20:00:00Z")), [active]);
  assert.equal(app.failedAlertUpdate(previous, "B").items.length, 0);
});

test("a malformed alert response is distinct from a successful empty result", async () => {
  app.fetch = async () => ({ ok: true, json: () => ({}) });
  await assert.rejects(app.fetchCanadianAlerts(45, -73), /Invalid alert response/);
  app.fetch = async () => ({ ok: true, json: () => ({ features: [] }) });
  assert.equal((await app.fetchCanadianAlerts(45, -73)).length, 0);
});
