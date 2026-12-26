function _extends() { return _extends = Object.assign ? Object.assign.bind() : function (n) { for (var e = 1; e < arguments.length; e++) { var t = arguments[e]; for (var r in t) ({}).hasOwnProperty.call(t, r) && (n[r] = t[r]); } return n; }, _extends.apply(null, arguments); }
/** @jsxRuntime classic */
/* ---------------------------------------------------------------------------
   Clean Weather — a minimalist weather app
   A small React app that fetches weather from Open-Meteo and renders it with
   gradient backgrounds, a 24-hour line chart, and an 8-day line chart with a
   per-day detail panel.
--------------------------------------------------------------------------- */

const {
  useState,
  useEffect,
  useMemo,
  useRef,
  useContext,
  createContext
} = React;

/* ---------------------------------------------------------------------------
   Open-Meteo helpers
   - Geocoding: https://geocoding-api.open-meteo.com/v1/search
   - Forecast:  https://api.open-meteo.com/v1/forecast
--------------------------------------------------------------------------- */

async function fetchJson(url, {
  signal,
  timeoutMs = 10000,
  headers,
  errorMessage = "Request failed"
} = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const forwardAbort = () => controller.abort();
  if (signal?.aborted) forwardAbort();else signal?.addEventListener("abort", forwardAbort, {
    once: true
  });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const r = await fetch(url, {
      headers,
      signal: controller.signal
    });
    if (!r.ok) throw new Error(errorMessage);
    return await r.json();
  } catch (error) {
    if (timedOut) throw new Error(errorMessage);
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", forwardAbort);
  }
}
async function geocodeCity(query, lang, signal) {
  const params = new URLSearchParams({
    name: query,
    count: 5,
    language: lang,
    format: "json"
  });
  const j = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?${params}`, {
    signal,
    errorMessage: "Geocoding failed"
  });
  return j.results || [];
}
async function reverseGeocode(lat, lon, lang, signal) {
  const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json`;
  const j = await fetchJson(url, {
    signal,
    headers: {
      "Accept-Language": lang
    },
    errorMessage: "Reverse geocoding failed"
  });
  const a = j.address || {};
  const name = a.city || a.town || a.village || a.municipality || a.hamlet || a.county || null;
  const country = a.country_code?.toUpperCase() || "";
  // The country drives alerts, so keep it even when no place name is found.
  return name || country ? {
    name,
    country
  } : null;
}
async function fetchForecast(lat, lon, signal) {
  const params = new URLSearchParams({
    latitude: lat,
    longitude: lon,
    current: "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m,uv_index",
    hourly: "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,precipitation_probability,precipitation,snowfall,wind_speed_10m,uv_index,is_day",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,sunrise,sunset,uv_index_max,precipitation_probability_max,precipitation_sum,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant",
    timezone: "auto",
    forecast_days: 8
  });
  return fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`, {
    signal,
    timeoutMs: 12000,
    errorMessage: "Forecast fetch failed"
  });
}
async function fetchAllergies(lat, lon, signal) {
  const params = new URLSearchParams({
    latitude: lat,
    longitude: lon,
    hourly: "alder_pollen,birch_pollen,grass_pollen,mugwort_pollen,olive_pollen,ragweed_pollen",
    timezone: "auto",
    forecast_days: 4
  });
  const j = await fetchJson(`https://air-quality-api.open-meteo.com/v1/air-quality?${params}`, {
    signal,
    timeoutMs: 12000,
    errorMessage: "Pollen fetch failed"
  });
  return j?.hourly?.time ? j : null;
}
async function fetchCanadianAlerts(lat, lon, signal) {
  // GeoMet accepts a bounding box in longitude/latitude order. A small box
  // around the selected point reliably intersects any active alert polygon.
  const radius = 0.01;
  const params = new URLSearchParams({
    f: "json",
    bbox: [lon - radius, lat - radius, lon + radius, lat + radius].join(","),
    limit: 50
  });
  const j = await fetchJson(`https://api.weather.gc.ca/collections/weather-alerts/items?${params}`, {
    signal,
    timeoutMs: 8000,
    errorMessage: "Alert fetch failed"
  });
  if (!Array.isArray(j?.features)) throw new Error("Invalid alert response");
  const unique = new Map();
  for (const feature of j.features) {
    const p = feature.properties || {};
    const key = p.id || p.feature_id || `${p.alert_code}-${p.publication_datetime}`;
    if (!unique.has(key)) unique.set(key, feature);
  }
  return [...unique.values()];
}

// An unknown country may be Canada, so check it too. Outside Canada the
// alert service simply returns nothing.
function alertKeyFor(place) {
  const country = place.country?.toUpperCase();
  return !country || country === "CA" ? `${place.lat},${place.lon}` : null;
}

// A failed update must never turn into an apparent all-clear.
function failedAlertUpdate(previous, key) {
  return {
    key,
    failed: true,
    items: previous?.key === key ? previous.items : []
  };
}
function activeAlerts(items, now) {
  return items.filter(({
    properties: p
  }) => {
    const end = Date.parse(p?.expiration_datetime || p?.event_end_datetime);
    return !Number.isFinite(end) || end > now;
  });
}

// Gradient thresholds are calibrated in °F.
function toF(tempC) {
  return tempC * 9 / 5 + 32;
}

// Client-side unit conversion — all API data is stored in metric
function convertTemp(c, units) {
  return units === "imperial" ? c * 9 / 5 + 32 : c;
}
function convertWind(kmh, units) {
  return units === "imperial" ? kmh * 0.621371 : kmh;
}
function convertPrecip(mm, units) {
  return units === "imperial" ? mm * 0.0393701 : mm;
}

// Open-Meteo's apparent temperature factors in wind, which can make a warm,
// humid day look cooler than the air temperature. For warm conditions, use the
// humidex as well and show whichever is more representative of the heat.
function feelsLikeTemperature(tempC, humidity, apparentC) {
  const fallback = Number.isFinite(apparentC) ? apparentC : tempC;
  if (!Number.isFinite(tempC) || !Number.isFinite(humidity) || tempC < 20) return fallback;
  const relativeHumidity = Math.min(100, Math.max(1, humidity));
  const gamma = Math.log(relativeHumidity / 100) + 17.625 * tempC / (243.04 + tempC);
  const dewPoint = 243.04 * gamma / (17.625 - gamma);
  const vapourPressure = 6.11 * Math.exp(5417.753 * (1 / 273.16 - 1 / (273.15 + dewPoint)));
  const humidex = tempC + 0.5555 * (vapourPressure - 10);
  return Math.max(tempC, fallback, humidex);
}
function dailyFeelsLikeRange(data, dayIdx) {
  const day = data?.daily?.time?.[dayIdx];
  const hourly = data?.hourly;
  if (!day || !hourly?.time) return null;
  const values = hourly.time.reduce((result, time, index) => {
    if (!time.startsWith(day)) return result;
    const feelsLike = feelsLikeTemperature(hourly.temperature_2m?.[index], hourly.relative_humidity_2m?.[index], hourly.apparent_temperature?.[index]);
    return Number.isFinite(feelsLike) ? [...result, feelsLike] : result;
  }, []);
  return values.length ? {
    min: Math.min(...values),
    max: Math.max(...values)
  } : null;
}

/* ---------------------------------------------------------------------------
   Internationalization (English / French)
   - STRINGS holds static UI copy; values may be plain strings or functions.
   - LangContext carries the active language; useT() returns a `t(key, …args)`
     lookup whose `.lang` exposes the current language for the helpers below.
   - Dynamic content (weather labels, UV, allergies, compass, dates) is handled
     by the lang-aware helper functions, since those map data → text.
--------------------------------------------------------------------------- */

const STRINGS = {
  en: {
    tempUnits: "Temperature units",
    language: "Language",
    useMyLocation: "Use my location",
    searchCity: "Search city",
    searchPlaceholder: "Search a city",
    searching: "Searching…",
    searchResults: "Search results",
    searchUnavailable: "Unable to search right now.",
    go: "Go",
    refreshForecast: "Refresh forecast",
    retry: "Retry",
    forecastUnavailable: "Unable to update the forecast.",
    showingDataFrom: "Showing data from",
    previewing: "Previewing",
    hiShort: "H",
    loShort: "L",
    feels: "Feels",
    feelsLike: "Feels Like",
    humidity: "Humidity",
    wind: "Wind",
    uvIndex: "UV Index",
    hourlyForecast: "Hourly Forecast",
    tapToPreview: "tap to preview",
    now: "Now",
    eightDayForecast: "8-Day Forecast",
    tapDayForDetails: "tap a day for details",
    today: "Today",
    todayShort: "Today",
    forecast: "Forecast",
    allergies: "Allergies",
    precipitation: "Precipitation",
    expected: "expected",
    gusts: "Gusts",
    from: "from",
    maxUv: "Max UV",
    sunrise: "Sunrise",
    sunset: "Sunset",
    daylight: "Daylight",
    low: "Low",
    loadingForecast: "Loading forecast…",
    updatingForecast: "Updating forecast…",
    noMatches: q => `No matches for "${q}"`,
    geolocationUnavailable: "Geolocation not available",
    locationDenied: "Location access is turned off for this site.",
    locationFailed: "Unable to find your location.",
    locationTimeout: "Finding your location took too long.",
    currentLocation: "Current location",
    officialAlerts: "Official weather alerts",
    alertsUnavailable: "Canadian alerts unavailable.",
    alertsStale: "Couldn’t refresh Canadian alerts. Showing earlier alerts.",
    snowTotal: "Snowfall",
    snowAhead: "Snow still to come",
    waterEquivalent: "water equivalent",
    radar: "Weather radar",
    issuedByEccc: "Environment and Climate Change Canada",
    alertUntil: "Until",
    dataCredit: "Data by Open-Meteo",
    pollenCredit: "Pollen by CAMS",
    placeCredit: "Place name © OpenStreetMap contributors",
    refreshed: "Refreshed"
  },
  fr: {
    tempUnits: "Unités de température",
    language: "Langue",
    useMyLocation: "Utiliser ma position",
    searchCity: "Rechercher une ville",
    searchPlaceholder: "Rechercher une ville",
    searching: "Recherche…",
    searchResults: "Résultats de recherche",
    searchUnavailable: "Recherche temporairement indisponible.",
    go: "OK",
    refreshForecast: "Actualiser les prévisions",
    retry: "Réessayer",
    forecastUnavailable: "Impossible d’actualiser les prévisions.",
    showingDataFrom: "Données affichées depuis",
    previewing: "Aperçu",
    hiShort: "Max",
    loShort: "Min",
    feels: "Ressenti",
    feelsLike: "Ressenti",
    humidity: "Humidité",
    wind: "Vent",
    uvIndex: "Indice UV",
    hourlyForecast: "Prévisions horaires",
    tapToPreview: "touchez pour un aperçu",
    now: "Maint.",
    eightDayForecast: "Prévisions sur 8 jours",
    tapDayForDetails: "touchez un jour pour les détails",
    today: "Aujourd'hui",
    todayShort: "Auj.",
    forecast: "Prévision",
    allergies: "Allergies",
    precipitation: "Précipitations",
    expected: "prévus",
    gusts: "Rafales",
    from: "de",
    maxUv: "UV max",
    sunrise: "Lever",
    sunset: "Coucher",
    daylight: "Jour",
    low: "Min",
    loadingForecast: "Chargement des prévisions…",
    updatingForecast: "Mise à jour des prévisions…",
    noMatches: q => `Aucun résultat pour « ${q} »`,
    geolocationUnavailable: "Géolocalisation non disponible",
    locationDenied: "L’accès à la position est désactivé pour ce site.",
    locationFailed: "Impossible de trouver votre position.",
    locationTimeout: "La recherche de votre position a pris trop de temps.",
    currentLocation: "Position actuelle",
    officialAlerts: "Alertes météo officielles",
    alertsUnavailable: "Alertes canadiennes indisponibles.",
    alertsStale: "Mise à jour impossible. Les alertes affichées datent du dernier relevé.",
    snowTotal: "Neige prévue",
    snowAhead: "Neige encore à venir",
    waterEquivalent: "en équivalent d’eau",
    radar: "Radar météo",
    issuedByEccc: "Environnement et Changement climatique Canada",
    alertUntil: "Jusqu'au",
    dataCredit: "Données par Open-Meteo",
    pollenCredit: "Pollen par CAMS",
    placeCredit: "Nom du lieu © les contributeurs d’OpenStreetMap",
    refreshed: "Actualisé"
  }
};
const LangContext = createContext("en");

// Resolve a string key for a given language (functions receive args).
function tr(lang, key, ...args) {
  const dict = STRINGS[lang] || STRINGS.en;
  const v = dict[key] ?? STRINGS.en[key] ?? key;
  return typeof v === "function" ? v(...args) : v;
}

// Hook for components rendered inside <LangContext.Provider>.
function useT() {
  const lang = useContext(LangContext);
  const t = (key, ...args) => tr(lang, key, ...args);
  t.lang = lang;
  return t;
}
function localeFor(lang) {
  return lang === "fr" ? "fr-FR" : "en-US";
}

/* ---------------------------------------------------------------------------
   Weather code → label, icon, gradient
--------------------------------------------------------------------------- */

// WMO weather interpretation codes
const WX = {
  0: {
    label: "Clear",
    icon: "sun",
    group: "clear"
  },
  1: {
    label: "Mainly clear",
    icon: "sun",
    group: "clear"
  },
  2: {
    label: "Partly cloudy",
    icon: "partly",
    group: "partly"
  },
  3: {
    label: "Overcast",
    icon: "cloud",
    group: "cloud"
  },
  45: {
    label: "Fog",
    icon: "fog",
    group: "fog"
  },
  48: {
    label: "Rime fog",
    icon: "fog",
    group: "fog"
  },
  51: {
    label: "Light drizzle",
    icon: "drizzle",
    group: "rain"
  },
  53: {
    label: "Drizzle",
    icon: "drizzle",
    group: "rain"
  },
  55: {
    label: "Heavy drizzle",
    icon: "drizzle",
    group: "rain"
  },
  56: {
    label: "Freezing drizzle",
    icon: "sleet",
    group: "rain"
  },
  57: {
    label: "Freezing drizzle",
    icon: "sleet",
    group: "rain"
  },
  61: {
    label: "Light rain",
    icon: "rain",
    group: "rain"
  },
  63: {
    label: "Rain",
    icon: "rain",
    group: "rain"
  },
  65: {
    label: "Heavy rain",
    icon: "rain",
    group: "rain"
  },
  66: {
    label: "Freezing rain",
    icon: "sleet",
    group: "rain"
  },
  67: {
    label: "Freezing rain",
    icon: "sleet",
    group: "rain"
  },
  71: {
    label: "Light snow",
    icon: "snow",
    group: "snow"
  },
  73: {
    label: "Snow",
    icon: "snow",
    group: "snow"
  },
  75: {
    label: "Heavy snow",
    icon: "snow",
    group: "snow"
  },
  77: {
    label: "Snow grains",
    icon: "snow",
    group: "snow"
  },
  80: {
    label: "Rain showers",
    icon: "rain",
    group: "rain"
  },
  81: {
    label: "Rain showers",
    icon: "rain",
    group: "rain"
  },
  82: {
    label: "Heavy showers",
    icon: "rain",
    group: "rain"
  },
  85: {
    label: "Snow showers",
    icon: "snow",
    group: "snow"
  },
  86: {
    label: "Snow showers",
    icon: "snow",
    group: "snow"
  },
  95: {
    label: "Thunderstorm",
    icon: "storm",
    group: "storm"
  },
  96: {
    label: "Thunderstorm",
    icon: "storm",
    group: "storm"
  },
  99: {
    label: "Thunderstorm",
    icon: "storm",
    group: "storm"
  }
};
function wxInfo(code) {
  return WX[code] || {
    label: "—",
    icon: "cloud",
    group: "cloud"
  };
}

// French weather labels, keyed by the English label (codes share labels).
const WX_LABEL_FR = {
  "Clear": "Dégagé",
  "Mainly clear": "Plutôt dégagé",
  "Partly cloudy": "Partiellement nuageux",
  "Overcast": "Couvert",
  "Fog": "Brouillard",
  "Rime fog": "Brouillard givrant",
  "Light drizzle": "Bruine légère",
  "Drizzle": "Bruine",
  "Heavy drizzle": "Bruine forte",
  "Freezing drizzle": "Bruine verglaçante",
  "Light rain": "Pluie légère",
  "Rain": "Pluie",
  "Heavy rain": "Pluie forte",
  "Freezing rain": "Pluie verglaçante",
  "Light snow": "Neige légère",
  "Snow": "Neige",
  "Heavy snow": "Neige forte",
  "Snow grains": "Grésil",
  "Rain showers": "Averses",
  "Heavy showers": "Averses fortes",
  "Snow showers": "Averses de neige",
  "Thunderstorm": "Orage"
};
function wxLabel(code, lang) {
  const info = wxInfo(code);
  return lang === "fr" ? WX_LABEL_FR[info.label] || info.label : info.label;
}

// GeolocationPositionError code → string key. The browser's own message is
// English and technical.
function locationErrorKey(code) {
  return code === 1 ? "locationDenied" : code === 3 ? "locationTimeout" : "locationFailed";
}

// UV index → descriptive level, localized.
function uvLabel(uv, lang) {
  if (uv == null) return "—";
  const en = uv < 3 ? "Low" : uv < 6 ? "Moderate" : uv < 8 ? "High" : uv < 11 ? "Very High" : "Extreme";
  if (lang !== "fr") return en;
  return {
    "Low": "Faible",
    "Moderate": "Modéré",
    "High": "Élevé",
    "Very High": "Très élevé",
    "Extreme": "Extrême"
  }[en];
}
function weatherIcon(code, isDay = true) {
  const info = wxInfo(code);
  if (isDay) return info.icon;
  if (info.icon === "sun") return "moon";
  if (info.icon === "partly") return "partly-night";
  return info.icon;
}

// Keep weather states recognizable at a glance, even before reading the label.
// These bright tones are chosen to remain clear against the app's dark gradients.
function weatherIconColor(code, isDay = true) {
  if (wxInfo(code).icon === "sleet") return "#fcd583";
  const group = wxInfo(code).group;
  if (!isDay && group === "clear") return "#c4b5fd"; // moonlit lavender
  if (!isDay && group === "partly") return "#c4b5fd"; // moon behind cloud
  if (group === "clear") return "#fde047"; // sunshine yellow
  if (group === "partly") return "#fbbf24"; // warm sun through cloud
  if (group === "cloud") return "#cbd5e1"; // soft blue-grey
  if (group === "fog") return "#d1d5db"; // mist grey
  if (group === "rain") return "#60a5fa"; // rain blue
  if (group === "snow") return "#a5f3fc"; // icy cyan
  if (group === "storm") return "#c4b5fd"; // electric violet
  return "#ffffff";
}

// Build a gradient based on temperature and condition group (and day/night).
// Daytime palettes are weather-toned; night palettes stay dark.
function gradientFor(temp, group, isDay) {
  // Night → deep indigos and near-blacks
  if (!isDay) {
    if (group === "storm") return ["#160a2e", "#241247", "#06040f"];
    if (group === "rain") return ["#0e1a33", "#1a2a4d", "#05080f"];
    if (group === "snow") return ["#15243a", "#27395a", "#0a1020"];
    if (group === "fog") return ["#181b24", "#2a2e3a", "#0a0c12"];
    if (group === "cloud") return ["#101520", "#1c2430", "#080c14"];
    if (group === "partly") return ["#0c1838", "#182448", "#060c20"];
    return ["#080e30", "#121c48", "#040818"]; // clear night
  }
  // Daytime — deep, muted weather tones make the condition-coloured icons pop.
  if (group === "storm") return ["#1f1a38", "#342d5a", "#161227"]; // deep violet-grey
  if (group === "rain") return ["#10243c", "#1c3b5a", "#0c1929"]; // midnight rain blue
  if (group === "snow") return ["#18334b", "#2b5773", "#10253a"]; // deep ice blue
  if (group === "fog") return ["#343a4a", "#50596b", "#252a35"]; // charcoal mist
  if (group === "cloud") return ["#233447", "#3a5367", "#192838"]; // slate sky
  if (group === "partly") return ["#123555", "#1d5f88", "#0c2a45"]; // deep blue sky
  // Clear sky — temperature-based, deliberately dark backdrops for yellow icons.
  if (temp >= 90) return ["#7c2d12", "#b45309", "#4a1d0b"]; // deep scorching amber
  if (temp >= 75) return ["#0c3b60", "#0e5c88", "#082a45"]; // deep warm sky
  if (temp >= 60) return ["#102f52", "#1e5784", "#0c2642"]; // deep clear blue
  if (temp >= 40) return ["#162d4d", "#254c75", "#0c203b"]; // cool blue
  return ["#25255c", "#343b83", "#171944"]; // cold indigo
}

/* ---------------------------------------------------------------------------
   Minimalist SVG icons (line style, single color = currentColor)
--------------------------------------------------------------------------- */

function Icon({
  name,
  className = "w-8 h-8",
  color,
  style
}) {
  const stroke = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.6,
    strokeLinecap: "round",
    strokeLinejoin: "round"
  };
  const iconStyle = color ? {
    ...style,
    color
  } : style;
  switch (name) {
    case "sun":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("circle", {
        cx: "12",
        cy: "12",
        r: "4"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M12 2v2M12 20v2M2 12h2M20 12h2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"
      }));
    case "moon":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M20 14.5A7.7 7.7 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"
      }));
    case "partly":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("circle", {
        cx: "8",
        cy: "9",
        r: "3.2"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M8 2.5v1.5M3.2 9H1.7M4.3 4.3l1 1M11.7 4.3l-1 1"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M17 19a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 19h9z"
      }));
    case "partly-night":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M11 4.2a5.2 5.2 0 0 0 2.3 9.9A5.7 5.7 0 1 1 11 4.2z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M17 19a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 19h9z"
      }));
    case "cloud":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M17 18a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 18h9z"
      }));
    case "rain":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M17 14a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 14h9z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M9 17l-1 3M13 17l-1 3M17 17l-1 3"
      }));
    case "drizzle":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M17 14a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 14h9z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M10 17v1.5M14 17v1.5M12 19v1.5"
      }));
    case "snow":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M17 14a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 14h9z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M9 18l.01.01M13 18l.01.01M17 18l.01.01M11 20l.01.01M15 20l.01.01"
      }));
    case "sleet":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M17 14a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 14h9z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M10 17l-1 2M14 17l-.01.01M17 17l-1 2M12 19l.01.01"
      }));
    case "fog":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M4 10h12M6 14h14M4 18h12"
      }));
    case "storm":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M17 13a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.5 3.5 0 0 0 8 13h9z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M11 14l-2 4h3l-1 4 4-6h-3l1-2z"
      }));
    case "search":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("circle", {
        cx: "11",
        cy: "11",
        r: "6"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M20 20l-3.5-3.5"
      }));
    case "refresh":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M20 7v5h-5"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M4 17v-5h5"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M6.1 9a7 7 0 0 1 11.7-2L20 9M4 15l2.2 2a7 7 0 0 0 11.7-2"
      }));
    case "location":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z"
      }), /*#__PURE__*/React.createElement("circle", {
        cx: "12",
        cy: "9",
        r: "2.5"
      }));
    case "wind":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M3 9h12a3 3 0 1 0-3-3M3 15h15a3 3 0 1 1-3 3"
      }));
    case "drop":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M12 3s6 7 6 11a6 6 0 1 1-12 0c0-4 6-11 6-11z"
      }));
    case "uv":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("circle", {
        cx: "12",
        cy: "12",
        r: "3"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M12 4v2M12 18v2M4 12h2M18 12h2M6 6l1.4 1.4M16.6 16.6L18 18"
      }));
    case "allergy":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M12 20V9"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M12 15c-4.5 0-7-2.7-7-7 4.3 0 7 2.4 7 7z"
      }), /*#__PURE__*/React.createElement("path", {
        d: "M12 12c4.5 0 7-2.7 7-7-4.3 0-7 2.4-7 7z"
      }));
    case "feels":
      return /*#__PURE__*/React.createElement("svg", _extends({
        viewBox: "0 0 24 24",
        className: className,
        style: iconStyle
      }, stroke), /*#__PURE__*/React.createElement("path", {
        d: "M10 14V5a2 2 0 1 1 4 0v9a4 4 0 1 1-4 0z"
      }));
    default:
      return null;
  }
}

/* ---------------------------------------------------------------------------
   Formatting helpers
--------------------------------------------------------------------------- */

function parseLocalDateTime(iso) {
  if (!iso) return null;
  const [date, time = "00:00"] = iso.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const [hh = 0, mm = 0] = time.split(":").map(Number);
  return {
    y,
    m,
    d,
    hh,
    mm
  };
}
function localAsUtcDate(iso) {
  const p = parseLocalDateTime(iso);
  return p ? new Date(Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm)) : null;
}
function fmtHour(iso, lang) {
  const p = parseLocalDateTime(iso);
  if (!p) return "—";
  if (lang === "fr") return `${p.hh} h`; // French uses 24-hour time
  const h = p.hh % 12 || 12;
  return `${h} ${p.hh < 12 ? "AM" : "PM"}`;
}
function fmtPreviewTime(iso, lang) {
  const d = localAsUtcDate(iso);
  return d ? d.toLocaleString(localeFor(lang), {
    weekday: "short",
    hour: "numeric",
    hour12: lang !== "fr",
    timeZone: "UTC"
  }) : "—";
}
function fmtDay(iso, idx, lang) {
  if (idx === 0) return tr(lang, "todayShort");
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString(localeFor(lang), {
    weekday: "short",
    timeZone: "UTC"
  });
}
function fmtTime(iso, lang) {
  if (!iso) return "—";
  const p = parseLocalDateTime(iso);
  if (!p) return "—";
  if (lang === "fr") return `${p.hh}:${String(p.mm).padStart(2, "0")}`; // 24-hour
  const h = p.hh % 12 || 12;
  return `${h}:${String(p.mm).padStart(2, "0")} ${p.hh < 12 ? "AM" : "PM"}`;
}
function fmtPrecip(mm, units, lang = "en") {
  const inches = units === "imperial";
  const unit = inches ? lang === "fr" ? "po" : "in" : "mm";
  if (mm == null || mm < 0.05) return `0 ${unit}`;
  const amount = convertPrecip(mm, units);
  const digits = inches ? amount < 0.1 ? 2 : 1 : mm < 1 ? 1 : 0;
  const value = Math.max(amount, inches ? 0.01 : 0).toLocaleString(localeFor(lang), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
  return `${inches && amount < 0.01 ? "<" : ""}${value} ${unit}`;
}
function fmtSnow(cm, units, lang) {
  if (!Number.isFinite(cm) || cm <= 0) return null;
  const inches = units === "imperial";
  const amount = inches ? cm / 2.54 : cm;
  const value = Math.max(0.1, amount).toLocaleString(localeFor(lang), {
    maximumFractionDigits: 1
  });
  return `${amount < 0.1 ? "<" : ""}${value} ${inches ? lang === "fr" ? "po" : "in" : "cm"}`;
}

// Only use explicit freezing rain/drizzle codes. Skip elapsed hours for today.
function freezingForecast({
  daily,
  hourly,
  current
}, idx, lang) {
  const day = daily.time[idx];
  const freezing = code => [56, 57, 66, 67].includes(code);
  if (idx === 0 && freezing(current.weather_code)) {
    return [wxLabel(current.weather_code, lang), tr(lang, "now")];
  }
  const i = hourly.time.findIndex((time, i) => time.startsWith(day) && time > current.time && freezing(hourly.weather_code[i]));
  return i < 0 ? null : [wxLabel(hourly.weather_code[i], lang), fmtHour(hourly.time[i], lang)];
}

// The API's daily values cover midnight to midnight. For today, replace the
// amounts, chance and conditions with what is still ahead, so that snow which
// already fell (or was only modelled overnight) is not shown as coming.
function restOfToday(data) {
  const {
    current,
    daily,
    hourly
  } = data;
  const midnight = `${daily.time[1]}T00:00`;
  // Hourly values cover the hour ending at their timestamp.
  const ahead = hourly.time.flatMap((time, i) => time > current.time && (time.startsWith(daily.time[0]) || time === midnight) ? [i] : []);
  const values = key => ahead.map(i => hourly[key]?.[i]).filter(Number.isFinite);
  const sum = list => list.reduce((total, value) => total + value, 0);
  const chances = values("precipitation_probability");
  const today = {
    weather_code: Math.max(current.weather_code, ...values("weather_code")),
    snowfall_sum: sum(values("snowfall")),
    precipitation_sum: sum(values("precipitation")),
    precipitation_probability_max: chances.length ? Math.max(...chances) : null
  };
  const replaced = Object.entries(today).map(([key, value]) => [key, [value, ...(daily[key] || []).slice(1)]]);
  return {
    ...data,
    daily: {
      ...daily,
      ...Object.fromEntries(replaced)
    }
  };
}
function precipitationSublabels(probability, mm, units, snow, lang) {
  if (snow) {
    return [Number.isFinite(probability) ? `${Math.round(probability)}%` : null, `❄︎ ${snow}`].filter(Boolean);
  }
  const hasAmount = Number.isFinite(mm) && mm >= 0.05;
  const hasChance = Number.isFinite(probability) && (probability >= 30 || hasAmount);
  return [hasChance ? `${Math.round(probability)}%` : null, hasAmount ? fmtPrecip(mm, units, lang) : null].filter(Boolean);
}
function compassDir(deg, lang) {
  if (deg == null) return "—";
  // French swaps W (West) for O (Ouest).
  const dirs = lang === "fr" ? ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSO", "SO", "OSO", "O", "ONO", "NO", "NNO"] : ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return dirs[Math.round(deg % 360 / 22.5) % 16];
}
function round(n) {
  return Math.round(n);
}
function dayIndexForTime(daily, iso) {
  const day = iso?.slice(0, 10);
  const idx = daily?.time?.findIndex(d => d === day) ?? -1;
  return idx >= 0 ? idx : 0;
}
const POLLEN_TYPES = [{
  key: "alder_pollen",
  label: "Alder",
  labelFr: "Aulne"
}, {
  key: "birch_pollen",
  label: "Birch",
  labelFr: "Bouleau"
}, {
  key: "grass_pollen",
  label: "Grass",
  labelFr: "Graminées"
}, {
  key: "mugwort_pollen",
  label: "Mugwort",
  labelFr: "Armoise"
}, {
  key: "olive_pollen",
  label: "Olive",
  labelFr: "Olivier"
}, {
  key: "ragweed_pollen",
  label: "Ragweed",
  labelFr: "Ambroisie"
}];
function allergyLevel(value, lang) {
  const fr = lang === "fr";
  if (value == null) return {
    label: fr ? "Indisponible" : "Unavailable",
    sub: fr ? "Aucune donnée pollen" : "No pollen data",
    value: "—"
  };
  if (value < 1) return {
    label: fr ? "Faible" : "Low",
    sub: fr ? "Pollen minimal" : "Minimal pollen",
    value: fr ? "Faible" : "Low"
  };
  if (value < 20) return {
    label: fr ? "Modéré" : "Moderate",
    sub: `${Math.round(value)} grains/m³`,
    value: fr ? "Mod" : "Mod"
  };
  if (value < 80) return {
    label: fr ? "Élevé" : "High",
    sub: `${Math.round(value)} grains/m³`,
    value: fr ? "Élevé" : "High"
  };
  return {
    label: fr ? "Très élevé" : "Very High",
    sub: `${Math.round(value)} grains/m³`,
    value: fr ? "Très" : "Very"
  };
}

// The pollen service answers with empty series outside its coverage (Europe).
function hasPollenData(allergies) {
  return POLLEN_TYPES.some(type => allergies?.hourly?.[type.key]?.some(Number.isFinite));
}
function allergySummary(allergies, day, lang) {
  const hourly = allergies?.hourly;
  if (!hourly?.time?.length || !day) {
    return null;
  }
  let top = null;
  for (const type of POLLEN_TYPES) {
    const values = hourly.time.map((t, i) => t.startsWith(day) ? hourly[type.key]?.[i] : null).filter(v => typeof v === "number" && Number.isFinite(v));
    if (!values.length) continue;
    const max = Math.max(...values);
    if (!top || max > top.max) top = {
      ...type,
      max
    };
  }
  if (!top) return null;
  const level = allergyLevel(top.max, lang);
  const typeLabel = lang === "fr" ? top.labelFr : top.label;
  return {
    value: level.value,
    sub: `${level.label} · ${typeLabel} ${level.sub.toLowerCase()}`
  };
}

/* ---------------------------------------------------------------------------
   UI Components
--------------------------------------------------------------------------- */

function LanguageToggle({
  lang,
  setLang
}) {
  const t = useT();
  return /*#__PURE__*/React.createElement("div", {
    className: "glass rounded-full p-1 flex items-center text-sm shrink-0",
    role: "group",
    "aria-label": t("language")
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setLang("en"),
    className: `min-h-10 px-4 rounded-full transition ${lang === "en" ? "bg-white/25 font-medium" : "opacity-75 hover:opacity-100"}`,
    "aria-pressed": lang === "en"
  }, "EN"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setLang("fr"),
    className: `min-h-10 px-4 rounded-full transition ${lang === "fr" ? "bg-white/25 font-medium" : "opacity-75 hover:opacity-100"}`,
    "aria-pressed": lang === "fr"
  }, "FR"));
}
function UnitToggle({
  units,
  setUnits
}) {
  const t = useT();
  return /*#__PURE__*/React.createElement("div", {
    className: "glass rounded-full p-1 flex items-center text-sm shrink-0",
    role: "group",
    "aria-label": t("tempUnits")
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setUnits("metric"),
    className: `min-h-10 px-4 rounded-full transition ${units === "metric" ? "bg-white/25 font-medium" : "opacity-75 hover:opacity-100"}`,
    "aria-pressed": units === "metric"
  }, "\xB0C"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setUnits("imperial"),
    className: `min-h-10 px-4 rounded-full transition ${units === "imperial" ? "bg-white/25 font-medium" : "opacity-75 hover:opacity-100"}`,
    "aria-pressed": units === "imperial"
  }, "\xB0F"));
}
function TopBar({
  place,
  onSearch,
  onSelectResult,
  onClearSearch,
  onLocate,
  onRefresh,
  query,
  setQuery,
  locating,
  refreshing,
  searching,
  searchError,
  searchResults
}) {
  const [open, setOpen] = useState(false);
  const t = useT();
  const toggleSearch = () => {
    if (open) onClearSearch();
    setOpen(value => !value);
  };
  return /*#__PURE__*/React.createElement("header", {
    className: "px-4 sm:px-6 lg:px-8 pt-4 sm:pt-6 pb-3"
  }, /*#__PURE__*/React.createElement("div", {
    className: "max-w-6xl mx-auto flex items-center gap-3"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: onLocate,
    title: t("useMyLocation"),
    "aria-label": t("useMyLocation"),
    disabled: locating,
    className: "icon-btn"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: "location",
    className: "w-5 h-5"
  })), /*#__PURE__*/React.createElement("div", {
    className: "min-w-0 flex-1 text-center sm:text-left"
  }, /*#__PURE__*/React.createElement("div", {
    className: "text-xs sm:text-sm uppercase tracking-[0.2em] opacity-75 truncate"
  }, place?.country || " "), /*#__PURE__*/React.createElement("div", {
    className: "text-xl sm:text-2xl font-semibold leading-tight truncate"
  }, place?.name || "—")), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: onRefresh,
    title: t("refreshForecast"),
    "aria-label": t("refreshForecast"),
    disabled: refreshing,
    className: "icon-btn"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: "refresh",
    className: `w-5 h-5 ${refreshing ? "animate-spin" : ""}`
  })), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: toggleSearch,
    title: t("searchCity"),
    "aria-label": t("searchCity"),
    className: "icon-btn",
    "aria-expanded": open,
    "aria-controls": "city-search-panel"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: "search",
    className: "w-5 h-5"
  })))), open && /*#__PURE__*/React.createElement("div", {
    id: "city-search-panel",
    className: "absolute left-0 right-0 top-20 px-4 sm:px-6 lg:px-8 z-20"
  }, /*#__PURE__*/React.createElement("div", {
    className: "glass-strong search-panel mx-auto max-w-2xl overflow-hidden",
    "aria-busy": searching
  }, /*#__PURE__*/React.createElement("form", {
    onSubmit: e => {
      e.preventDefault();
      onSearch(query);
    },
    className: "p-2 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: "search",
    className: "w-5 h-5 ml-2 opacity-80"
  }), /*#__PURE__*/React.createElement("input", {
    autoFocus: true,
    value: query,
    onChange: e => setQuery(e.target.value),
    placeholder: t("searchPlaceholder"),
    "aria-label": t("searchCity"),
    className: "min-h-11 flex-1 bg-transparent outline-none placeholder-white/60 px-1"
  }), /*#__PURE__*/React.createElement("button", {
    type: "submit",
    disabled: searching || !query.trim(),
    className: "min-h-11 px-4 rounded-xl bg-white/20 hover:bg-white/30 text-sm font-medium"
  }, searching ? t("searching") : t("go"))), searchResults.length > 0 && /*#__PURE__*/React.createElement("div", {
    className: "border-t border-white/15 p-2",
    "aria-label": t("searchResults")
  }, /*#__PURE__*/React.createElement("div", {
    className: "px-3 pt-1 pb-2 text-[10px] uppercase tracking-wider opacity-65"
  }, t("searchResults")), /*#__PURE__*/React.createElement("div", {
    className: "max-h-72 overflow-y-auto"
  }, searchResults.map(result => {
    const region = [result.admin1, result.country].filter(Boolean).join(", ");
    return /*#__PURE__*/React.createElement("button", {
      type: "button",
      key: result.id || `${result.latitude},${result.longitude}`,
      onClick: () => {
        onSelectResult(result);
        setOpen(false);
      },
      className: "w-full min-h-12 px-3 py-2 rounded-xl text-left hover:bg-white/15 focus-visible:bg-white/15 transition"
    }, /*#__PURE__*/React.createElement("span", {
      className: "block font-medium leading-tight"
    }, result.name), region && /*#__PURE__*/React.createElement("span", {
      className: "block text-xs opacity-70 mt-0.5"
    }, region));
  }))), searchError && /*#__PURE__*/React.createElement("div", {
    role: "alert",
    className: "border-t border-white/15 px-4 py-3 text-sm"
  }, searchError))));
}
const ALERT_RANK = {
  red: 3,
  orange: 2,
  yellow: 1
};

// Without a forecast time zone this falls back to the device's, still labelled.
function fmtAlertEnd(value, lang, timeZone) {
  return new Date(value).toLocaleString(localeFor(lang), {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone
  });
}
function AlertBanner({
  state,
  onRetry,
  timeZone
}) {
  const t = useT();
  if (!state) return null;
  const alerts = activeAlerts(state.items, Date.now());
  if (!alerts.length && !state.failed) return null;
  const sorted = [...alerts].sort((a, b) => {
    const colourA = (a.properties?.risk_colour_en || "").toLowerCase();
    const colourB = (b.properties?.risk_colour_en || "").toLowerCase();
    return (ALERT_RANK[colourB] || 0) - (ALERT_RANK[colourA] || 0);
  });
  return /*#__PURE__*/React.createElement("aside", {
    className: "mx-4 sm:mx-6 lg:mx-auto lg:max-w-6xl mt-2 space-y-2 fade-in",
    "aria-label": t("officialAlerts")
  }, state.failed && /*#__PURE__*/React.createElement("div", {
    role: "status",
    className: "glass rounded-2xl flex items-center justify-between gap-3 px-4 py-2 text-sm"
  }, /*#__PURE__*/React.createElement("span", null, t(alerts.length ? "alertsStale" : "alertsUnavailable")), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: onRetry,
    className: "min-h-10 px-2 font-medium underline shrink-0"
  }, t("retry"))), sorted.map((feature, idx) => {
    const p = feature.properties || {};
    const colour = (p.risk_colour_en || "yellow").toLowerCase();
    const isRed = colour === "red";
    const panelClass = colour === "red" ? "bg-red-700/95 text-white border-red-200/40" : colour === "orange" ? "bg-orange-400/95 text-slate-950 border-orange-100/60" : "bg-yellow-300/95 text-slate-950 border-yellow-100/70";
    const title = t.lang === "fr" ? p.alert_name_fr || p.alert_short_name_fr || p.alert_name_en : p.alert_name_en || p.alert_short_name_en || p.alert_name_fr;
    const body = t.lang === "fr" ? p.alert_text_fr || p.alert_text_en : p.alert_text_en || p.alert_text_fr;
    const impact = t.lang === "fr" ? p.impact_fr || p.impact_en : p.impact_en || p.impact_fr;
    const expires = p.expiration_datetime || p.event_end_datetime;
    const key = p.id || p.feature_id || `${title}-${idx}`;
    return /*#__PURE__*/React.createElement("details", {
      key: key,
      className: `rounded-2xl border shadow-lg ${panelClass}`
    }, /*#__PURE__*/React.createElement("summary", {
      className: "list-none cursor-pointer px-4 py-3 flex items-start gap-3"
    }, /*#__PURE__*/React.createElement("span", {
      className: `mt-0.5 w-6 h-6 rounded-full grid place-items-center font-bold shrink-0 ${isRed ? "bg-white text-red-700" : "bg-slate-950 text-white"}`
    }, "!"), /*#__PURE__*/React.createElement("span", {
      className: "min-w-0 flex-1"
    }, /*#__PURE__*/React.createElement("span", {
      className: "block text-xs uppercase tracking-wider font-semibold opacity-75"
    }, t("officialAlerts")), /*#__PURE__*/React.createElement("span", {
      className: "block font-semibold leading-tight mt-0.5"
    }, title || p.alert_type), /*#__PURE__*/React.createElement("span", {
      className: "block text-xs mt-1 opacity-75"
    }, t("issuedByEccc"))), /*#__PURE__*/React.createElement("span", {
      "aria-hidden": "true",
      className: "text-xl leading-none opacity-70"
    }, "\u2304")), /*#__PURE__*/React.createElement("div", {
      className: "px-4 pb-4 text-sm border-t border-current/20 pt-3"
    }, impact && /*#__PURE__*/React.createElement("p", {
      className: "font-semibold mb-2"
    }, impact), body && /*#__PURE__*/React.createElement("p", {
      className: "whitespace-pre-line leading-relaxed"
    }, body), expires && /*#__PURE__*/React.createElement("p", {
      className: "text-xs mt-3 opacity-75"
    }, t("alertUntil"), " ", fmtAlertEnd(expires, t.lang, timeZone))));
  }));
}
function CurrentSection({
  data,
  units,
  onClearSelection
}) {
  const t = useT();
  if (!data) return null;
  const {
    current,
    daily
  } = data;
  const dayIdx = current.__dayIdx ?? dayIndexForTime(daily, current.time);
  const hi = round(convertTemp(daily.temperature_2m_max[dayIdx], units));
  const lo = round(convertTemp(daily.temperature_2m_min[dayIdx], units));
  const isPreview = !!current.__selected;
  const previewLabel = isPreview ? fmtPreviewTime(current.time, t.lang) : null;
  const feelsLike = feelsLikeTemperature(current.temperature_2m, current.relative_humidity_2m, current.apparent_temperature);
  return /*#__PURE__*/React.createElement("section", {
    className: "px-4 sm:px-6 lg:px-0 pt-2 pb-4 text-center lg:text-left fade-in"
  }, isPreview && /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: onClearSelection,
    className: "inline-flex items-center gap-1.5 glass rounded-full min-h-9 px-3 text-xs mb-3 hover:bg-white/15 transition"
  }, /*#__PURE__*/React.createElement("span", {
    className: "opacity-90"
  }, t("previewing"), " ", previewLabel), /*#__PURE__*/React.createElement("span", {
    className: "opacity-70"
  }, "\xD7")), /*#__PURE__*/React.createElement(Icon, {
    name: weatherIcon(current.weather_code, !!current.is_day),
    color: weatherIconColor(current.weather_code, !!current.is_day),
    className: "weather-icon w-14 h-14 sm:w-16 sm:h-16 mx-auto lg:mx-0"
  }), /*#__PURE__*/React.createElement("div", {
    className: "hero-temp leading-none font-extralight num mt-2"
  }, round(convertTemp(current.temperature_2m, units)), "\xB0"), /*#__PURE__*/React.createElement("div", {
    className: "text-lg opacity-95"
  }, wxLabel(current.weather_code, t.lang)), /*#__PURE__*/React.createElement("div", {
    className: "text-sm opacity-80 mt-1 num"
  }, t("hiShort"), ": ", hi, "\xB0  \xB7  ", t("loShort"), ": ", lo, "\xB0  \xB7  ", t("feels"), " ", round(convertTemp(feelsLike, units)), "\xB0"));
}
function StatCard({
  icon,
  label,
  value,
  sub
}) {
  return /*#__PURE__*/React.createElement("div", {
    className: "glass stat-card flex flex-col items-center lg:items-start text-center lg:text-left min-w-0"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-1.5 opacity-80 text-[11px] sm:text-xs uppercase tracking-wider"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: icon,
    className: "w-4 h-4"
  }), /*#__PURE__*/React.createElement("span", null, label)), /*#__PURE__*/React.createElement("div", {
    className: "text-xl sm:text-2xl font-medium num mt-1 truncate max-w-full"
  }, value), sub && /*#__PURE__*/React.createElement("div", {
    className: "text-xs opacity-75 mt-0.5"
  }, sub));
}
function StatGrid({
  data,
  units
}) {
  const t = useT();
  if (!data) return null;
  const c = data.current;
  const uv = c.uv_index;
  const windUnit = units === "imperial" ? "mph" : "km/h";
  const feelsLike = feelsLikeTemperature(c.temperature_2m, c.relative_humidity_2m, c.apparent_temperature);
  return /*#__PURE__*/React.createElement("div", {
    className: "px-4 sm:px-6 lg:px-0 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2 gap-3"
  }, /*#__PURE__*/React.createElement(StatCard, {
    icon: "feels",
    label: t("feelsLike"),
    value: `${round(convertTemp(feelsLike, units))}°`
  }), /*#__PURE__*/React.createElement(StatCard, {
    icon: "drop",
    label: t("humidity"),
    value: `${round(c.relative_humidity_2m)}%`
  }), /*#__PURE__*/React.createElement(StatCard, {
    icon: "wind",
    label: t("wind"),
    value: `${round(convertWind(c.wind_speed_10m, units))} ${windUnit}`
  }), /*#__PURE__*/React.createElement(StatCard, {
    icon: "uv",
    label: t("uvIndex"),
    value: uv != null ? round(uv) : "—",
    sub: uvLabel(uv, t.lang)
  }));
}

/* ---------------------------------------------------------------------------
   TempChart — SVG line chart used by both hourly and daily forecasts.
   - `points` is an array of objects: { temp, label, sublabels?, icon, highlight? }
   - The line is a smooth Catmull-Rom-like curve drawn through every point.
   - Each point shows: temp label above the dot, then icon, then x-label, then sublabels.
--------------------------------------------------------------------------- */

// Build a smooth path through a list of [x, y] points using a Catmull-Rom-like cubic.
function smoothPath(pts) {
  if (pts.length < 2) return "";
  const d = [`M ${pts[0][0]},${pts[0][1]}`];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || p2;
    const t = 0.18; // tension
    const c1x = p1[0] + (p2[0] - p0[0]) * t;
    const c1y = p1[1] + (p2[1] - p0[1]) * t;
    const c2x = p2[0] - (p3[0] - p1[0]) * t;
    const c2y = p2[1] - (p3[1] - p1[1]) * t;
    d.push(`C ${c1x},${c1y} ${c2x},${c2y} ${p2[0]},${p2[1]}`);
  }
  return d.join(" ");
}
function rgb([r, g, b]) {
  return `rgb(${r}, ${g}, ${b})`;
}

// Map a temperature (in °C) to a color along a cool→warm scale.
function tempColor(tC) {
  const stops = [{
    t: -20,
    c: [125, 211, 252]
  },
  // sky-300
  {
    t: 0,
    c: [147, 197, 253]
  },
  // blue-300
  {
    t: 10,
    c: [165, 243, 252]
  },
  // cyan-200
  {
    t: 20,
    c: [253, 230, 138]
  },
  // amber-200
  {
    t: 28,
    c: [251, 191, 36]
  },
  // amber-400
  {
    t: 35,
    c: [251, 146, 60]
  },
  // orange-400
  {
    t: 45,
    c: [239, 68, 68]
  } // red-500
  ];
  if (tC <= stops[0].t) return rgb(stops[0].c);
  if (tC >= stops[stops.length - 1].t) return rgb(stops[stops.length - 1].c);
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i],
      b = stops[i + 1];
    if (tC >= a.t && tC <= b.t) {
      const k = (tC - a.t) / (b.t - a.t);
      return rgb([Math.round(a.c[0] + (b.c[0] - a.c[0]) * k), Math.round(a.c[1] + (b.c[1] - a.c[1]) * k), Math.round(a.c[2] + (b.c[2] - a.c[2]) * k)]);
    }
  }
  return "#fff";
}

// Convert any displayed temperature to °C for the color scale.
function toC(temp, units) {
  return units === "imperial" ? (temp - 32) * 5 / 9 : temp;
}
function pointLabel(point, low) {
  const temperatures = low ? `${round(point.temp)}° / ${round(low.temp)}°` : `${round(point.temp)}°`;
  return [point.label, point.condition, temperatures, ...point.sublabels].join(", ");
}
function TempChart({
  points,
  units,
  secondary = null,
  height = 170,
  colWidth = 64,
  fillWidth = false,
  padTop = 32,
  padBottom = 56,
  onPointClick = null,
  selectedIdx = null
}) {
  const svgRef = useRef(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const pointCount = points?.length || 0;
  useEffect(() => {
    const container = svgRef.current?.parentElement;
    if (!fillWidth || !container) return;
    const observer = new ResizeObserver(([entry]) => {
      setContainerWidth(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [fillWidth, pointCount]);

  // Expand the columns to fill wide cards without stretching text or icons.
  // Keep the minimum column width so narrow screens can still scroll.
  if (fillWidth && pointCount) colWidth = Math.max(colWidth, containerWidth / pointCount);
  if (!points?.length) return null;
  const W = points.length * colWidth;
  const H = height;
  const innerTop = padTop;
  const innerBottom = H - padBottom;
  const innerH = Math.max(40, innerBottom - innerTop);

  // Range across the primary line (and secondary, if given) for a shared y-scale
  const allTemps = secondary ? [...points.map(p => p.temp), ...secondary.map(p => p.temp)] : points.map(p => p.temp);
  const minT = Math.min(...allTemps);
  const maxT = Math.max(...allTemps);
  const span = Math.max(1, maxT - minT);
  const yFor = t => innerBottom - (t - minT) / span * innerH;
  const xFor = i => i * colWidth + colWidth / 2;
  const linePts = points.map((p, i) => [xFor(i), yFor(p.temp)]);
  const linePath = smoothPath(linePts);
  const secPts = secondary ? secondary.map((p, i) => [xFor(i), yFor(p.temp)]) : null;
  const secPath = secPts ? smoothPath(secPts) : null;
  return /*#__PURE__*/React.createElement("svg", {
    ref: svgRef,
    viewBox: `0 0 ${W} ${H}`,
    width: W,
    height: H,
    style: {
      display: "block"
    }
  }, points.map((p, i) => {
    const isHighlighted = selectedIdx != null ? i === selectedIdx : p.highlight;
    return isHighlighted ? /*#__PURE__*/React.createElement("rect", {
      key: `hl-${i}`,
      x: i * colWidth + 2,
      y: 4,
      width: colWidth - 4,
      height: H - 8,
      rx: "10",
      fill: selectedIdx != null && i === selectedIdx ? "rgba(125,211,252,0.18)" : "rgba(255,255,255,0.08)",
      stroke: selectedIdx != null && i === selectedIdx ? "rgba(125,211,252,0.45)" : "none",
      strokeWidth: "1"
    }) : null;
  }), secPath && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("path", {
    d: secPath,
    fill: "none",
    stroke: "rgba(255,255,255,0.35)",
    strokeWidth: "2",
    strokeLinecap: "round"
  }), secPts.map(([x, y], i) => /*#__PURE__*/React.createElement("circle", {
    key: `sc-${i}`,
    cx: x,
    cy: y,
    r: "2.5",
    fill: "rgba(255,255,255,0.6)"
  })), secondary.map((p, i) => {
    // Place the low label above the dot when there's room; otherwise below.
    // Clamp so it never crashes into the icon row at the bottom.
    const [, sy] = secPts[i];
    const [, hy] = linePts[i];
    const gap = sy - hy; // distance between high (above) and low (below) on this column
    const placeAbove = gap > 22;
    const yOffset = placeAbove ? -8 : 16;
    const labelY = Math.min(innerBottom + 14, sy + yOffset);
    return /*#__PURE__*/React.createElement("text", {
      key: `sl-${i}`,
      x: secPts[i][0],
      y: labelY,
      textAnchor: "middle",
      fontSize: "11",
      fill: "rgba(255,255,255,0.7)",
      style: {
        fontVariantNumeric: "tabular-nums"
      }
    }, Math.round(p.temp), "\xB0");
  })), /*#__PURE__*/React.createElement("path", {
    d: linePath,
    fill: "none",
    stroke: "rgba(255,255,255,0.85)",
    strokeWidth: "2",
    strokeLinecap: "round"
  }), points.map((p, i) => {
    const [x, y] = linePts[i];
    const color = tempColor(toC(p.temp, units));
    const labelY = Math.max(14, y - 10);
    return /*#__PURE__*/React.createElement("g", {
      key: `p-${i}`
    }, /*#__PURE__*/React.createElement("text", {
      x: x,
      y: labelY,
      textAnchor: "middle",
      fontSize: "12",
      fontWeight: "600",
      fill: color,
      style: {
        fontVariantNumeric: "tabular-nums"
      }
    }, Math.round(p.temp), "\xB0"), /*#__PURE__*/React.createElement("circle", {
      cx: x,
      cy: y,
      r: "3",
      fill: color
    }));
  }), points.map((p, i) => {
    const x = xFor(i);
    const sublabels = p.sublabels || (p.sublabel ? [p.sublabel] : []);
    return /*#__PURE__*/React.createElement("g", {
      key: `b-${i}`
    }, /*#__PURE__*/React.createElement("foreignObject", {
      x: x - 11,
      y: H - padBottom + 6,
      width: "22",
      height: "22"
    }, /*#__PURE__*/React.createElement("div", {
      className: "weather-icon",
      style: {
        color: p.iconColor
      }
    }, /*#__PURE__*/React.createElement(Icon, {
      name: p.icon,
      color: p.iconColor,
      className: "w-[22px] h-[22px]"
    }))), /*#__PURE__*/React.createElement("text", {
      x: x,
      y: H - padBottom + 38,
      textAnchor: "middle",
      fontSize: "11",
      fill: "rgba(255,255,255,0.85)",
      style: {
        fontVariantNumeric: "tabular-nums",
        fontWeight: p.highlight ? 600 : 400
      }
    }, p.label), sublabels.map((sublabel, sublabelIdx) => /*#__PURE__*/React.createElement("text", {
      key: `${sublabel}-${sublabelIdx}`,
      x: x,
      y: H - padBottom + 51 + sublabelIdx * 12,
      textAnchor: "middle",
      fontSize: "10",
      fill: p.sublabelColor || "rgba(255,255,255,0.6)",
      style: {
        fontVariantNumeric: "tabular-nums"
      }
    }, sublabel)));
  }), onPointClick && points.map((p, i) => /*#__PURE__*/React.createElement("rect", {
    key: `tap-${i}`,
    x: i * colWidth,
    y: 0,
    width: colWidth,
    height: H,
    fill: "transparent",
    style: {
      cursor: "pointer"
    },
    role: "button",
    tabIndex: 0,
    "aria-label": pointLabel(p, secondary?.[i]),
    "aria-pressed": selectedIdx == null ? !!p.highlight : selectedIdx === i,
    onClick: () => onPointClick(i),
    onKeyDown: event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onPointClick(i);
      }
    }
  }, /*#__PURE__*/React.createElement("title", null, pointLabel(p, secondary?.[i])))));
}

// How far a wheel event should move a horizontal strip; 0 leaves it to the page.
function wheelScrollDelta({
  deltaX,
  deltaY,
  deltaMode,
  ctrlKey
}, {
  scrollLeft,
  scrollWidth,
  clientWidth
}) {
  // Keep pinch-zoom and native horizontal gestures.
  if (ctrlKey || Math.abs(deltaX) >= Math.abs(deltaY)) return 0;
  const max = scrollWidth - clientWidth;
  if (deltaY < 0 ? scrollLeft <= 0 : scrollLeft >= max - 1) return 0;
  return deltaMode === 1 ? deltaY * 16 : deltaY; // Firefox may report lines
}
function useWheelScroll(ref) {
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onWheel = event => {
      const delta = wheelScrollDelta(event, element);
      if (!delta) return;
      event.preventDefault();
      element.scrollLeft += delta;
    };
    element.addEventListener("wheel", onWheel, {
      passive: false
    });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);
}
function nextHourSelection(day, previous, index) {
  if (day === 0 && index === 0) return null;
  return previous === index ? null : index;
}
function hourlyPoints({
  hourly,
  current
}, startIdx, isToday, units, lang) {
  return hourly.time.slice(startIdx, startIdx + 24).map((time, i) => {
    const now = isToday && i === 0;
    const idx = startIdx + i;
    const code = now ? current.weather_code : hourly.weather_code[idx];
    const isDay = now ? current.is_day : hourly.is_day?.[idx] ?? 1;
    const snow = fmtSnow(hourly.snowfall?.[idx], units, lang);
    return {
      temp: convertTemp(now ? current.temperature_2m : hourly.temperature_2m[idx], units),
      label: now ? tr(lang, "now") : fmtHour(time, lang),
      condition: wxLabel(code, lang),
      // Hourly totals refer to a different interval than the current observation.
      sublabels: now ? [] : precipitationSublabels(hourly.precipitation_probability?.[idx], hourly.precipitation?.[idx], units, snow, lang),
      sublabelColor: snow ? "#a5f3fc" : "#7dd3fc",
      icon: weatherIcon(code, isDay),
      iconColor: weatherIconColor(code, isDay),
      highlight: now
    };
  });
}

// Open the tab from the original tap so a location prompt cannot trigger popup blocking.
function radarLink(place, lang) {
  if (place.country?.toUpperCase() !== "CA" && !(place.source === "device" && !place.country)) return null;
  const params = new URLSearchParams({
    lang,
    lat: place.lat.toFixed(2),
    lon: place.lon.toFixed(2),
    mode: place.source === "search" ? "city" : "device"
  });
  return `radar.html#${params}`;
}
function HourlyStrip({
  data,
  units,
  selectedIdx,
  onSelect,
  selectedDayIdx,
  startIdx,
  radarUrl
}) {
  const i18n = useT();
  const lang = i18n.lang;
  const sectionRef = useRef(null);
  const chartRef = useRef(null);
  useWheelScroll(chartRef);
  useEffect(() => {
    if (selectedDayIdx && sectionRef.current) {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      sectionRef.current.scrollIntoView({
        behavior: reduced ? "instant" : "smooth",
        block: "nearest"
      });
    }
  }, [selectedDayIdx]);

  // Scroll the chart to 6 AM when a future day is selected, back to start for today.
  useEffect(() => {
    if (!chartRef.current) return;
    chartRef.current.scrollLeft = selectedDayIdx ? 6 * 64 : 0;
  }, [selectedDayIdx]);
  if (!data) return null;
  const {
    daily
  } = data;
  const isToday = !selectedDayIdx;
  const points = hourlyPoints(data, startIdx, isToday, units, lang);
  const dayLabel = !isToday ? fmtDay(daily.time[selectedDayIdx], selectedDayIdx, lang) : null;
  return /*#__PURE__*/React.createElement("section", {
    ref: sectionRef,
    className: "forecast-section"
  }, /*#__PURE__*/React.createElement("div", {
    className: "hourly-heading"
  }, /*#__PURE__*/React.createElement("div", {
    className: "section-title"
  }, i18n("hourlyForecast"), /*#__PURE__*/React.createElement("span", {
    className: "ml-2 normal-case tracking-normal opacity-70"
  }, dayLabel ? `— ${dayLabel}` : i18n("tapToPreview"))), radarUrl && /*#__PURE__*/React.createElement("a", {
    className: "radar-link",
    target: "_blank",
    rel: "noopener noreferrer",
    href: radarUrl
  }, i18n("radar"), /*#__PURE__*/React.createElement("svg", {
    "aria-hidden": "true",
    viewBox: "0 0 16 16",
    width: "14",
    height: "14",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "1.5",
    strokeLinecap: "round",
    strokeLinejoin: "round"
  }, /*#__PURE__*/React.createElement("path", {
    d: "M4 12 12 4M4 4h8v8"
  })))), /*#__PURE__*/React.createElement("div", {
    ref: chartRef,
    className: "glass chart-shell overflow-x-auto no-scrollbar"
  }, /*#__PURE__*/React.createElement(TempChart, {
    points: points,
    units: units,
    height: 182,
    colWidth: 64,
    padBottom: 68,
    selectedIdx: selectedIdx,
    onPointClick: onSelect
  })));
}
function DetailRow({
  icon,
  label,
  value,
  sub
}) {
  return /*#__PURE__*/React.createElement("div", {
    className: "glass detail-row flex items-center gap-3"
  }, /*#__PURE__*/React.createElement("div", {
    className: "opacity-80"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: icon,
    className: "w-5 h-5"
  })), /*#__PURE__*/React.createElement("div", {
    className: "flex-1 min-w-0"
  }, /*#__PURE__*/React.createElement("div", {
    className: "text-[10px] uppercase tracking-wider opacity-70"
  }, label), /*#__PURE__*/React.createElement("div", {
    className: "text-base num font-medium break-words"
  }, value), sub && /*#__PURE__*/React.createElement("div", {
    className: "text-[11px] leading-snug opacity-70 num break-words"
  }, sub)));
}
function DailyDetail({
  data,
  units,
  idx
}) {
  const t = useT();
  if (!data || idx == null) return null;
  const {
    daily
  } = data;
  const info = wxInfo(daily.weather_code[idx]);
  const date = localAsUtcDate(daily.time[idx] + "T12:00:00");
  const dateStr = date.toLocaleDateString(localeFor(t.lang), {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC"
  });
  const hi = round(convertTemp(daily.temperature_2m_max[idx], units));
  const lo = round(convertTemp(daily.temperature_2m_min[idx], units));
  const dailyFeelsLike = dailyFeelsLikeRange(data, idx);
  const feelsHi = dailyFeelsLike?.max ?? daily.apparent_temperature_max?.[idx];
  const feelsLo = dailyFeelsLike?.min ?? daily.apparent_temperature_min?.[idx];
  const pop = (daily.precipitation_probability_max || [])[idx];
  const precip = (daily.precipitation_sum || [])[idx];
  const wind = (daily.wind_speed_10m_max || [])[idx];
  const gust = (daily.wind_gusts_10m_max || [])[idx];
  const windDir = (daily.wind_direction_10m_dominant || [])[idx];
  const uv = (daily.uv_index_max || [])[idx];
  const sunrise = (daily.sunrise || [])[idx];
  const sunset = (daily.sunset || [])[idx];
  const windUnit = units === "imperial" ? "mph" : "km/h";
  const snow = fmtSnow(daily.snowfall_sum?.[idx], units, t.lang);
  const ice = freezingForecast(data, idx, t.lang);
  const allergy = allergySummary(data.allergies, daily.time[idx], t.lang);

  // Daylight length, derived from sunrise/sunset
  let daylight = "—";
  if (sunrise && sunset) {
    const ms = localAsUtcDate(sunset) - localAsUtcDate(sunrise);
    const h = Math.floor(ms / 3.6e6);
    const m = Math.floor((ms - h * 3.6e6) / 6e4);
    daylight = `${h}h ${m}m`;
  }
  return /*#__PURE__*/React.createElement("div", {
    className: "mt-3 fade-in",
    key: idx
  }, /*#__PURE__*/React.createElement("div", {
    className: "glass-strong rounded-2xl p-4"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between gap-3 mb-3"
  }, /*#__PURE__*/React.createElement("div", {
    className: "min-w-0"
  }, /*#__PURE__*/React.createElement("div", {
    className: "text-xs uppercase tracking-[0.2em] opacity-70"
  }, idx === 0 ? t("today") : t("forecast")), /*#__PURE__*/React.createElement("div", {
    className: "text-base font-medium truncate"
  }, dateStr), /*#__PURE__*/React.createElement("div", {
    className: "text-sm opacity-90"
  }, wxLabel(daily.weather_code[idx], t.lang))), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-3"
  }, /*#__PURE__*/React.createElement(Icon, {
    name: info.icon,
    color: weatherIconColor(daily.weather_code[idx]),
    className: "weather-icon w-10 h-10"
  }), /*#__PURE__*/React.createElement("div", {
    className: "text-right"
  }, /*#__PURE__*/React.createElement("div", {
    className: "text-2xl num font-medium leading-none"
  }, hi, "\xB0"), /*#__PURE__*/React.createElement("div", {
    className: "text-sm num opacity-75 mt-0.5"
  }, lo, "\xB0")))), (snow || ice) && /*#__PURE__*/React.createElement("div", {
    className: "winter-row"
  }, snow && /*#__PURE__*/React.createElement("span", null, /*#__PURE__*/React.createElement(Icon, {
    name: "snow",
    className: "w-5 h-5",
    color: "#a5f3fc"
  }), t(idx === 0 ? "snowAhead" : "snowTotal"), " ", /*#__PURE__*/React.createElement("strong", null, snow)), ice && /*#__PURE__*/React.createElement("span", null, /*#__PURE__*/React.createElement(Icon, {
    name: "sleet",
    className: "w-5 h-5",
    color: "#fcd583"
  }), ice[0], " ", /*#__PURE__*/React.createElement("strong", null, ice[1]))), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-[repeat(auto-fill,minmax(9.25rem,1fr))] sm:grid-cols-3 gap-2"
  }, allergy && /*#__PURE__*/React.createElement(DetailRow, {
    icon: "allergy",
    label: t("allergies"),
    value: allergy.value,
    sub: allergy.sub
  }), /*#__PURE__*/React.createElement(DetailRow, {
    icon: "feels",
    label: t("feelsLike"),
    value: feelsHi != null ? `${round(convertTemp(feelsHi, units))}°` : "—",
    sub: feelsLo != null ? `${t("low")} ${round(convertTemp(feelsLo, units))}°` : null
  }), /*#__PURE__*/React.createElement(DetailRow, {
    icon: "drop",
    label: t("precipitation"),
    value: pop != null ? `${pop}%` : "—",
    sub: precip != null ? `${fmtPrecip(precip, units, t.lang)} ${t(snow ? "waterEquivalent" : "expected")}` : null
  }), /*#__PURE__*/React.createElement(DetailRow, {
    icon: "wind",
    label: t("wind"),
    value: wind != null ? `${round(convertWind(wind, units))} ${windUnit}` : "—",
    sub: [gust != null ? `${t("gusts")} ${round(convertWind(gust, units))} ${windUnit}` : null, windDir != null ? `${t("from")} ${compassDir(windDir, t.lang)}` : null].filter(Boolean).join(" · ") || null
  }), /*#__PURE__*/React.createElement(DetailRow, {
    icon: "uv",
    label: t("maxUv"),
    value: uv != null ? `${round(uv)}` : "—",
    sub: uvLabel(uv, t.lang)
  }), /*#__PURE__*/React.createElement(DetailRow, {
    icon: "sun",
    label: t("sunrise"),
    value: fmtTime(sunrise, t.lang),
    sub: `${t("daylight")} ${daylight}`
  }), /*#__PURE__*/React.createElement(DetailRow, {
    icon: "sun",
    label: t("sunset"),
    value: fmtTime(sunset, t.lang),
    sub: null
  }))));
}
function DailyList({
  data,
  units,
  selectedIdx,
  onSelect
}) {
  const t = useT();
  const chartRef = useRef(null);
  useWheelScroll(chartRef);
  if (!data) return null;
  const {
    daily
  } = data;

  // Two lines: highs (primary) and lows (secondary). Today is the default
  // highlight, but a selected day overrides it via TempChart's selectedIdx.
  const highs = daily.time.map((d, i) => ({
    temp: convertTemp(daily.temperature_2m_max[i], units),
    label: fmtDay(d, i, t.lang),
    condition: wxLabel(daily.weather_code[i], t.lang),
    icon: wxInfo(daily.weather_code[i]).icon,
    iconColor: weatherIconColor(daily.weather_code[i]),
    highlight: i === 0,
    sublabels: precipitationSublabels((daily.precipitation_probability_max || [])[i], daily.precipitation_sum?.[i], units, fmtSnow(daily.snowfall_sum?.[i], units, t.lang), t.lang),
    sublabelColor: "#7dd3fc"
  }));
  const lows = daily.time.map((d, i) => ({
    temp: convertTemp(daily.temperature_2m_min[i], units),
    icon: wxInfo(daily.weather_code[i]).icon,
    iconColor: weatherIconColor(daily.weather_code[i])
  }));
  return /*#__PURE__*/React.createElement("section", {
    className: "forecast-section mb-6"
  }, /*#__PURE__*/React.createElement("div", {
    className: "section-title"
  }, t("eightDayForecast"), /*#__PURE__*/React.createElement("span", {
    className: "ml-2 normal-case tracking-normal opacity-60"
  }, t("tapDayForDetails"))), /*#__PURE__*/React.createElement("div", {
    ref: chartRef,
    className: "glass chart-shell overflow-x-auto no-scrollbar"
  }, /*#__PURE__*/React.createElement(TempChart, {
    points: highs,
    secondary: lows,
    units: units,
    height: 242,
    colWidth: 72,
    fillWidth: true,
    padTop: 36,
    padBottom: 82,
    selectedIdx: selectedIdx,
    onPointClick: onSelect
  })), /*#__PURE__*/React.createElement(DailyDetail, {
    data: data,
    units: units,
    idx: selectedIdx ?? 0
  }));
}

/* ---------------------------------------------------------------------------
   App
--------------------------------------------------------------------------- */

const AUTO_REFRESH_MS = 10 * 60 * 1000;
const FOCUS_REFRESH_MS = 5 * 60 * 1000;
function App() {
  const [place, setPlace] = useState(() => {
    try {
      const saved = localStorage.getItem("cleanweather.place");
      if (saved) return JSON.parse(saved);
    } catch {}
    return {
      name: "Longueuil, Quebec",
      country: "CA",
      lat: 45.5312,
      lon: -73.5183
    };
  });
  const [data, setData] = useState(null);
  const [alerts, setAlerts] = useState(null);
  const [alertRetry, setAlertRetry] = useState(0);
  const alertKey = alertKeyFor(place);
  const [loading, setLoading] = useState(true);
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState(null); // a STRINGS key
  const [forecastFailed, setForecastFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [fetchedAt, setFetchedAt] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [selectedHourIdx, setSelectedHourIdx] = useState(null); // null = "Now"
  const [selectedDayIdx, setSelectedDayIdx] = useState(0); // 0 = Today
  const locateRequestRef = useRef(0);
  const locateAbortRef = useRef(null);
  const searchRequestRef = useRef(0);
  const searchAbortRef = useRef(null);
  const loadedLocationRef = useRef(null);
  const loadedHourRef = useRef("");
  const [units, setUnits] = useState(() => {
    try {
      return localStorage.getItem("cleanweather.units") || "metric";
    } catch {
      return "metric";
    }
  });
  const [lang, setLang] = useState(() => {
    try {
      const saved = localStorage.getItem("cleanweather.lang");
      if (saved) return saved;
      return (navigator.language || "en").toLowerCase().startsWith("fr") ? "fr" : "en";
    } catch {
      return "en";
    }
  });

  // Local translator bound to App's own lang state (App provides the context,
  // so it can't consume it via useT()).
  const tr_ = (key, ...args) => tr(lang, key, ...args);

  // Persist preferences
  useEffect(() => {
    try {
      localStorage.setItem("cleanweather.place", JSON.stringify(place));
    } catch {}
  }, [place]);
  useEffect(() => {
    try {
      localStorage.setItem("cleanweather.units", units);
    } catch {}
  }, [units]);

  // Persist language choice and reflect it on <html lang>
  useEffect(() => {
    try {
      localStorage.setItem("cleanweather.lang", lang);
    } catch {}
    document.documentElement.lang = lang;
  }, [lang]);

  // Load forecasts for a new place or an explicit/automatic refresh. Abort the
  // previous request so rapid changes cannot waste bandwidth or update stale UI.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const locationKey = `${place.lat},${place.lon}`;
    const locationChanged = loadedLocationRef.current && loadedLocationRef.current !== locationKey;
    if (locationChanged) {
      setData(null);
      setFetchedAt(null);
      setSelectedHourIdx(null);
      setSelectedDayIdx(0);
    }
    setLoading(true);
    setForecastFailed(false);
    // Pollen is optional. Let the forecast render as soon as it arrives.
    let pollen = null;
    let forecastReady = false;
    fetchAllergies(place.lat, place.lon, controller.signal).then(result => {
      if (cancelled) return;
      pollen = result;
      if (forecastReady && result) setData(prev => ({
        ...prev,
        allergies: result
      }));
    }).catch(() => {}); // Not available in every region
    fetchForecast(place.lat, place.lon, controller.signal).then(d => {
      if (!cancelled) {
        // Retain previews across refreshes unless the chart has shifted.
        const hour = d.current.time.slice(0, 13);
        if (loadedHourRef.current !== hour) setSelectedHourIdx(null);
        if (loadedHourRef.current.slice(0, 10) !== hour.slice(0, 10)) setSelectedDayIdx(0);
        loadedHourRef.current = hour;
        loadedLocationRef.current = locationKey;
        forecastReady = true;
        // data is cleared on a location change, so prev is always this place.
        setData(prev => ({
          ...d,
          allergies: pollen ?? prev?.allergies ?? null
        }));
        setFetchedAt(new Date());
      }
    }).catch(e => {
      if (!cancelled && e.name !== "AbortError") setForecastFailed(true);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [place.lat, place.lon, refreshKey]);

  // Keep long-lived tabs fresh. A focused tab refreshes only when its data is
  // old enough; reconnecting after an offline period refreshes immediately.
  useEffect(() => {
    const refresh = () => setRefreshKey(value => value + 1);
    const interval = setInterval(refresh, AUTO_REFRESH_MS);
    const handleFocus = () => {
      if (!fetchedAt || Date.now() - fetchedAt.getTime() >= FOCUS_REFRESH_MS) refresh();
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", refresh);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", refresh);
    };
  }, [fetchedAt]);

  // Canadian alerts are official ECCC products. Keep this request separate so
  // alert service latency or downtime never delays the forecast.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    if (!alertKey) {
      setAlerts(null);
      return;
    }
    fetchCanadianAlerts(place.lat, place.lon, controller.signal).then(items => {
      if (!cancelled) setAlerts({
        key: alertKey,
        items,
        failed: false
      });
    }).catch(error => {
      if (!cancelled && error.name !== "AbortError") {
        setAlerts(previous => failedAlertUpdate(previous, alertKey));
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [place.lat, place.lon, alertKey, refreshKey, alertRetry]);

  // Absolute start index for the hourly strip — "now" for today, midnight for future days.
  const stripStartIdx = useMemo(() => {
    if (!data) return 0;
    if (!selectedDayIdx) {
      const prefix = (data.current.time || "").slice(0, 13);
      const idx = data.hourly.time.findIndex(t => t.startsWith(prefix));
      return idx < 0 ? 0 : idx;
    }
    const dayStr = data.daily.time[selectedDayIdx];
    const idx = data.hourly.time.findIndex(t => t.startsWith(dayStr));
    return idx < 0 ? 0 : idx;
  }, [data, selectedDayIdx]);

  // Either the live current, or a synthetic snapshot at the selected hour.
  const displayCurrent = useMemo(() => {
    if (!data) return null;
    if (selectedHourIdx == null) return data.current;
    const abs = stripStartIdx + selectedHourIdx;
    const h = data.hourly;
    if (abs < 0 || abs >= h.time.length) return data.current;
    const dayIdx = dayIndexForTime(data.daily, h.time[abs]);
    return {
      time: h.time[abs],
      temperature_2m: h.temperature_2m[abs],
      apparent_temperature: h.apparent_temperature?.[abs] ?? data.current.apparent_temperature,
      relative_humidity_2m: h.relative_humidity_2m?.[abs] ?? data.current.relative_humidity_2m,
      weather_code: h.weather_code[abs],
      wind_speed_10m: h.wind_speed_10m?.[abs] ?? data.current.wind_speed_10m,
      uv_index: h.uv_index?.[abs] ?? null,
      is_day: h.is_day?.[abs] ?? data.current.is_day,
      __dayIdx: dayIdx,
      __selected: true
    };
  }, [data, selectedHourIdx, stripStartIdx]);

  // The 8-day chart and its detail panel describe only the rest of today.
  const outlook = useMemo(() => data && restOfToday(data), [data]);

  // View-data swaps the current section's source.
  const viewData = useMemo(() => {
    if (!data) return null;
    return {
      ...data,
      current: displayCurrent
    };
  }, [data, displayCurrent]);
  const handleSearch = async q => {
    if (!q?.trim()) return;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const requestId = searchRequestRef.current + 1;
    searchRequestRef.current = requestId;
    try {
      setSearching(true);
      setSearchResults([]);
      setSearchError(null);
      const results = await geocodeCity(q.trim(), lang, controller.signal);
      if (searchRequestRef.current !== requestId) return;
      if (!results.length) {
        setSearchError(tr_("noMatches", q));
        return;
      }
      setSearchResults(results);
    } catch (e) {
      if (e.name !== "AbortError" && searchRequestRef.current === requestId) setSearchError(tr_("searchUnavailable"));
    } finally {
      if (searchRequestRef.current === requestId) setSearching(false);
    }
  };
  const handleQueryChange = value => {
    searchAbortRef.current?.abort();
    searchRequestRef.current += 1;
    setSearching(false);
    setSearchResults([]);
    setSearchError(null);
    setQuery(value);
  };
  const handleClearSearch = () => {
    searchAbortRef.current?.abort();
    searchRequestRef.current += 1;
    setSearching(false);
    setSearchResults([]);
    setSearchError(null);
    setQuery("");
  };
  const handleSelectSearchResult = result => {
    locateAbortRef.current?.abort();
    locateRequestRef.current += 1;
    setLocating(false);
    setLocationError(null);
    handleClearSearch();
    setPlace({
      name: result.name + (result.admin1 ? `, ${result.admin1}` : ""),
      source: "search",
      country: result.country_code,
      lat: result.latitude,
      lon: result.longitude
    });
  };
  const handleLocate = () => {
    if (!navigator.geolocation) {
      setLocationError("geolocationUnavailable");
      return;
    }
    locateAbortRef.current?.abort();
    const controller = new AbortController();
    locateAbortRef.current = controller;
    const requestId = locateRequestRef.current + 1;
    locateRequestRef.current = requestId;
    setLocating(true);
    setLocationError(null);
    navigator.geolocation.getCurrentPosition(async pos => {
      if (locateRequestRef.current !== requestId) return;
      const {
        latitude,
        longitude
      } = pos.coords;
      setPlace({
        source: "device",
        name: tr_("currentLocation"),
        country: "",
        lat: latitude,
        lon: longitude
      });
      try {
        const geo = await reverseGeocode(latitude, longitude, lang, controller.signal);
        if (geo && locateRequestRef.current === requestId) {
          setPlace(prev => prev.lat === latitude && prev.lon === longitude ? {
            ...prev,
            name: geo.name || prev.name,
            country: geo.country
          } : prev);
        }
      } catch {} finally {
        if (locateRequestRef.current === requestId) setLocating(false);
      }
    }, err => {
      if (locateRequestRef.current === requestId) {
        setLocationError(locationErrorKey(err.code));
        setLocating(false);
      }
    }, {
      timeout: 8000
    });
  };

  // Gradient (thresholds calibrated in °F)
  const gradient = useMemo(() => {
    if (!viewData) return ["#3a6fb5", "#9bc9e8", "#1d3f73"];
    const c = viewData.current;
    const tF = toF(c.temperature_2m);
    const g = wxInfo(c.weather_code).group;
    const isDay = !!c.is_day;
    return gradientFor(tF, g, isDay);
  }, [viewData, units]);
  const bgStyle = {
    backgroundImage: `linear-gradient(160deg, ${gradient[0]} 0%, ${gradient[1]} 50%, ${gradient[2]} 100%)`
  };
  return /*#__PURE__*/React.createElement(LangContext.Provider, {
    value: lang
  }, /*#__PURE__*/React.createElement("div", {
    className: "min-h-screen bg-anim relative",
    style: bgStyle
  }, /*#__PURE__*/React.createElement("div", {
    className: "pb-8 sm:pb-12 relative"
  }, /*#__PURE__*/React.createElement(TopBar, {
    place: place,
    query: query,
    setQuery: handleQueryChange,
    onSearch: handleSearch,
    onSelectResult: handleSelectSearchResult,
    onClearSearch: handleClearSearch,
    onLocate: handleLocate,
    onRefresh: () => setRefreshKey(value => value + 1),
    locating: locating,
    refreshing: loading,
    searching: searching,
    searchError: searchError,
    searchResults: searchResults
  }), locationError && /*#__PURE__*/React.createElement("div", {
    role: "alert",
    className: "mx-4 sm:mx-6 lg:mx-auto lg:max-w-6xl mt-2 glass rounded-xl px-4 py-2 text-sm"
  }, tr_(locationError)), forecastFailed && /*#__PURE__*/React.createElement("div", {
    role: "alert",
    className: "mx-4 sm:mx-6 lg:mx-auto lg:max-w-6xl mt-2 glass rounded-xl px-4 py-3 text-sm flex items-center gap-3"
  }, /*#__PURE__*/React.createElement("div", {
    className: "min-w-0 flex-1"
  }, /*#__PURE__*/React.createElement("div", null, tr_("forecastUnavailable")), data && fetchedAt && /*#__PURE__*/React.createElement("div", {
    className: "text-xs opacity-70 mt-0.5"
  }, tr_("showingDataFrom"), " ", fetchedAt.toLocaleTimeString(localeFor(lang)))), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setRefreshKey(value => value + 1),
    disabled: loading,
    className: "min-h-10 px-3 rounded-xl bg-white/15 hover:bg-white/25 font-medium shrink-0"
  }, tr_("retry"))), /*#__PURE__*/React.createElement(AlertBanner, {
    state: alerts?.key === alertKey ? alerts : null,
    onRetry: () => setAlertRetry(n => n + 1),
    timeZone: data?.timezone
  }), loading && !data ? /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-center py-24 opacity-80"
  }, tr_("loadingForecast")) : data ? /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("main", {
    className: "app-shell"
  }, /*#__PURE__*/React.createElement("div", {
    className: "lg:sticky lg:top-5 lg:self-start"
  }, /*#__PURE__*/React.createElement(CurrentSection, {
    data: viewData,
    units: units,
    onClearSelection: () => setSelectedHourIdx(null)
  }), /*#__PURE__*/React.createElement(StatGrid, {
    data: viewData,
    units: units
  }), loading && /*#__PURE__*/React.createElement("div", {
    className: "mx-4 sm:mx-6 lg:mx-0 mt-3 text-xs opacity-70 text-center lg:text-left"
  }, tr_("updatingForecast"))), /*#__PURE__*/React.createElement("div", {
    className: "min-w-0"
  }, /*#__PURE__*/React.createElement(HourlyStrip, {
    data: data,
    units: units,
    selectedIdx: selectedHourIdx,
    startIdx: stripStartIdx,
    radarUrl: radarLink(place, lang),
    onSelect: i => setSelectedHourIdx(prev => nextHourSelection(selectedDayIdx, prev, i)),
    selectedDayIdx: selectedDayIdx
  }), /*#__PURE__*/React.createElement(DailyList, {
    data: outlook,
    units: units,
    selectedIdx: selectedDayIdx,
    onSelect: i => {
      setSelectedDayIdx(i);
      setSelectedHourIdx(null);
    }
  }))), /*#__PURE__*/React.createElement("div", {
    className: "flex justify-center items-center gap-3 px-5 mt-4"
  }, /*#__PURE__*/React.createElement(LanguageToggle, {
    lang: lang,
    setLang: setLang
  }), /*#__PURE__*/React.createElement(UnitToggle, {
    units: units,
    setUnits: setUnits
  })), /*#__PURE__*/React.createElement("div", {
    className: "text-center text-[11px] opacity-60 px-5 mt-4"
  }, tr_("dataCredit"), hasPollenData(data.allergies) && ` · ${tr_("pollenCredit")}`, " · ", tr_("refreshed"), " ", fetchedAt ? fetchedAt.toLocaleTimeString(localeFor(lang)) : "…", place.source === "device" && /*#__PURE__*/React.createElement("div", {
    className: "mt-1"
  }, /*#__PURE__*/React.createElement("a", {
    className: "underline",
    href: "https://www.openstreetmap.org/copyright",
    target: "_blank",
    rel: "noopener noreferrer"
  }, tr_("placeCredit"))))) : null)));
}
ReactDOM.createRoot(document.getElementById("root")).render(/*#__PURE__*/React.createElement(App, null));
