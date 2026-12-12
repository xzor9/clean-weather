# Clean Weather

A minimalist weather app inspired by Mercury Weather. Real forecasts powered by [Open-Meteo](https://open-meteo.com/), rendered with smooth temperature charts, gradient backgrounds that shift with the conditions, and a per-day detail view.

## Features

- **Current conditions** with a large temperature, condition icon, and dynamic gradient background that adapts to temperature, weather group, and time of day.
- **24-hour line chart** with keyboard and touch support. Choose an hour for a preview or select Now for current conditions. The hero section, stats, and gradient all update.
- **8-day line chart** with separate lines for highs and lows. Tap any day to open a detail panel below with feels-like, precipitation amount and chance, wind speed/gusts/direction, max UV, and sunrise/sunset times.
- **Winter forecasts** with snowfall in centimetres or inches, daily water equivalent and the next forecast hour of freezing rain or drizzle on the selected day.
- **Stat grid** showing feels like, humidity, wind, and UV index.
- **City search and geolocation** via Open-Meteo's geocoding API.
- **Official Canadian weather alerts** from Environment and Climate Change Canada, including warnings, watches, advisories, impact level, and alert details. A failed alert check shows a retry button and keeps earlier unexpired alerts for the same location. For Canadian forecasts, Radar opens the Environment Canada map in a new tab. It uses a searched city directly. Otherwise it requests the device location on tap and falls back to the displayed forecast if unavailable. Coordinates are rounded to two decimal places for the map.
- **°C / °F toggle** with the choice persisted across reloads.

## Tech

- React 18 (CDN)
- Tailwind CSS (CDN)
- Precompiled JavaScript for GitHub Pages
- SVG charts and icons (no chart library)
- [Open-Meteo](https://open-meteo.com/) — free weather API, no key required
- [ECCC GeoMet](https://api.weather.gc.ca/) — official Canadian weather alerts, no key required

## Project structure

```
clean-weather/
├── index.html     # Loads React, Tailwind and the app
├── radar.html     # Location-aware redirect to the Canadian radar map
├── styles.css     # Global styles and custom utility classes
├── app.jsx        # The full React app: components, API helpers, charts
├── app.js         # Generated browser script
├── tests/         # Node regression tests
├── README.md
└── LICENSE
```

## Running it locally

The checked-in app.js is ready to serve. To edit the app, change app.jsx, regenerate app.js and commit both files. The following commands use Node.js 20 or newer.

```bash
npm install --no-save --package-lock=false @babel/core@7 @babel/cli@7 @babel/plugin-transform-react-jsx@7
npx babel app.jsx --plugins @babel/plugin-transform-react-jsx --out-file app.js
node --test tests/*.test.cjs
```

Pick whichever you have handy:

```bash
# Python (built in on macOS / most Linux):
python3 -m http.server 8000

# Node:
npx serve

# VS Code:
# Install the "Live Server" extension, then right-click index.html → "Open with Live Server"
```

Then open `http://localhost:8000` in your browser.

## Credits

- Weather data: [Open-Meteo](https://open-meteo.com/)
- Canadian weather alerts: [Environment and Climate Change Canada](https://weather.gc.ca/)
- Design inspiration: [Mercury Weather](https://mercuryweather.app/)

## License

[MIT](LICENSE)
