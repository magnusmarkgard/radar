import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AlertTriangle,
  ChevronDown,
  CloudRain,
  Crosshair,
  MapPin,
  Zap,
} from "lucide-react";
import "./styles.css";

const SWEDEN_CENTER = [15.2, 62.4];
const SWEDEN_BOUNDS = [
  [9.2, 54.8],
  [25.2, 69.4],
];

const EMPTY_FEATURE_COLLECTION = {
  type: "FeatureCollection",
  features: [],
};
const WARNINGS_CACHE_KEY = "radar.smhiWarnings.v1";

const FORECAST_GRID = [
  55.0, 56.0, 57.0, 58.0, 59.0, 60.0, 61.0, 62.0, 63.0, 64.0, 65.0, 66.0, 67.0, 68.0,
].flatMap((lat) =>
  [10.0, 11.5, 13.0, 14.5, 16.0, 17.5, 19.0, 20.5, 22.0, 23.5, 25.0].map((lon) => ({
    name: `${lat.toFixed(1)}, ${lon.toFixed(1)}`,
    lat,
    lon,
  })),
);

function clampIndex(index, length) {
  return Math.min(Math.max(index, 0), Math.max(length - 1, 0));
}

function classifyThunder(cape = 0) {
  const score = Math.min(cape / 22, 100);

  if (score >= 62) return { label: "Hög", score };
  if (score >= 32) return { label: "Måttlig", score };
  if (score >= 12) return { label: "Låg", score };
  return { label: "Minimal", score };
}

function classifyRain(precipitation = 0, probability = 0) {
  const score = Math.max(probability, Math.min(precipitation * 28, 100));

  if (score >= 70) return { label: "Hög", score };
  if (score >= 40) return { label: "Måttlig", score };
  if (score >= 15) return { label: "Låg", score };
  return { label: "Minimal", score };
}

async function fetchRadarFrames() {
  const response = await fetchWithTimeout("https://api.rainviewer.com/public/weather-maps.json");
  if (!response.ok) throw new Error("Kunde inte hämta radar");
  const data = await response.json();
  const frames = [...(data.radar?.past ?? []), ...(data.radar?.nowcast ?? [])];
  return { host: data.host, frames };
}

async function fetchWithTimeout(url, options = {}, timeout = 8000) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeout);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

async function fetchForecast() {
  const latitude = FORECAST_GRID.map((point) => point.lat).join(",");
  const longitude = FORECAST_GRID.map((point) => point.lon).join(",");
  const params = new URLSearchParams({
    latitude,
    longitude,
    hourly: "precipitation,precipitation_probability,cape,wind_gusts_10m",
    forecast_hours: "8",
    timezone: "Europe/Stockholm",
  });

  const response = await fetchWithTimeout(`https://api.open-meteo.com/v1/forecast?${params}`);
  if (!response.ok) throw new Error("Kunde inte hämta prognos");
  const payload = await response.json();
  const results = Array.isArray(payload) ? payload : [payload];
  const times = results[0]?.hourly?.time ?? [];

  return {
    times,
    points: results.map((item, index) => ({
      ...FORECAST_GRID[index],
      precipitation: item.hourly?.precipitation ?? [],
      probability: item.hourly?.precipitation_probability ?? [],
      cape: item.hourly?.cape ?? [],
      gusts: item.hourly?.wind_gusts_10m ?? [],
    })),
  };
}

async function fetchSmhiWarnings() {
  const isLocalhost = ["localhost", "127.0.0.1"].includes(window.location.hostname);
  const endpoints = [
    ...(isLocalhost ? [] : ["/api/smhi-warnings"]),
    "https://opendata-download-warnings.smhi.se/ibww/api/version/1/warning.json",
  ];
  let warnings = null;

  for (const endpoint of endpoints) {
    try {
      const response = await fetchWithTimeout(endpoint, {}, 20000);
      if (!response.ok) continue;
      warnings = await response.json();
      break;
    } catch {
      // Try the next endpoint before reporting the warning source as unavailable.
    }
  }

  if (!warnings) throw new Error("Kunde inte hämta SMHI-varningar");

  return warnings.flatMap((warning) =>
    (warning.warningAreas ?? [])
      .filter((warningArea) => warningArea.area?.geometry)
      .map((warningArea) => ({
        ...warningArea.area,
        properties: {
          id: warningArea.id,
          event: warning.event?.sv ?? "Vädervarning",
          areaName: warningArea.areaName?.sv ?? "Okänt område",
          level: warningArea.warningLevel?.sv ?? "Varning",
          levelCode: warningArea.warningLevel?.code ?? "MESSAGE",
          description: warningArea.eventDescription?.sv ?? warning.event?.sv ?? "Vädervarning",
          start: warningArea.approximateStart,
        },
      })),
  );
}

function readCachedWarnings() {
  try {
    const cached = window.localStorage.getItem(WARNINGS_CACHE_KEY);
    if (!cached) return [];
    const parsed = JSON.parse(cached);
    return Array.isArray(parsed?.features) ? parsed.features : [];
  } catch {
    return [];
  }
}

function writeCachedWarnings(features) {
  try {
    window.localStorage.setItem(
      WARNINGS_CACHE_KEY,
      JSON.stringify({
        cachedAt: new Date().toISOString(),
        features,
      }),
    );
  } catch {
    // Cache is optional; private browsing or blocked storage should not affect the app.
  }
}

function warningColorExpression(alpha = 0.32) {
  return [
    "match",
    ["get", "levelCode"],
    "RED",
    `rgba(218, 41, 28, ${alpha})`,
    "ORANGE",
    `rgba(245, 131, 32, ${alpha})`,
    "YELLOW",
    `rgba(255, 199, 44, ${alpha})`,
    "MESSAGE",
    `rgba(84, 111, 255, ${alpha})`,
    `rgba(115, 122, 132, ${alpha})`,
  ];
}

function timeLabel(value) {
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return new Intl.DateTimeFormat("sv-SE", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function buildRiskCollection(forecast, index, kind) {
  if (!forecast.points.length) return EMPTY_FEATURE_COLLECTION;
  const hourIndex = clampIndex(index, forecast.times.length);

  return {
    type: "FeatureCollection",
    features: forecast.points.map((point) => {
      const precipitation = Number(point.precipitation[hourIndex] ?? 0);
      const probability = Number(point.probability[hourIndex] ?? 0);
      const cape = Number(point.cape[hourIndex] ?? 0);
      const risk = kind === "rain" ? classifyRain(precipitation, probability) : classifyThunder(cape);

      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [point.lon, point.lat] },
        properties: {
          name: point.name,
          cape: Math.round(cape),
          precipitation: Number(precipitation.toFixed(1)),
          precipitationProbability: Math.round(probability),
          risk: risk.label,
          score: Math.round(risk.score),
        },
      };
    }),
  };
}

function nearestForecastPoint(forecast, location) {
  if (!forecast.points.length) return 0;
  return forecast.points.reduce((nearest, point) => {
    const nearestDistance = Math.hypot(nearest.lat - location.lat, nearest.lon - location.lon);
    const pointDistance = Math.hypot(point.lat - location.lat, point.lon - location.lon);
    return pointDistance < nearestDistance ? point : nearest;
  }, forecast.points[0]);
}

function getLocalRisk(forecast, index, location) {
  const point = nearestForecastPoint(forecast, location);
  if (!point) return { rain: 0, thunder: 0 };
  const hourIndex = clampIndex(index, forecast.times.length);
  const precipitation = Number(point.precipitation[hourIndex] ?? 0);
  const probability = Number(point.probability[hourIndex] ?? 0);
  const cape = Number(point.cape[hourIndex] ?? 0);

  return {
    rain: Math.round(classifyRain(precipitation, probability).score),
    thunder: Math.round(classifyThunder(cape).score),
  };
}

function buildTimelineSteps(radar, forecast) {
  const radarFrames = radar.frames ?? [];
  const forecastTimes = forecast.times ?? [];
  const currentRadarFrame = radarFrames.at(-1) ?? null;
  const pastRadarFrames = radarFrames.slice(0, -1);

  return [
    ...pastRadarFrames.map((frame) => ({
      type: "radar",
      label: timeLabel(frame.time * 1000),
      radarFrame: frame,
      forecastIndex: 0,
    })),
    {
      type: "now",
      label: "Nu",
      radarFrame: currentRadarFrame,
      forecastIndex: 0,
    },
    ...forecastTimes.slice(1).map((time, index) => ({
      type: "forecast",
      label: timeLabel(time),
      radarFrame: currentRadarFrame,
      forecastIndex: index + 1,
    })),
  ];
}

function getMapCenter(map) {
  const center = map?.getCenter?.();
  return center ? { lat: center.lat, lon: center.lng } : { lat: SWEDEN_CENTER[1], lon: SWEDEN_CENTER[0] };
}

function statusText(status) {
  if (status === "Redo") return null;
  return status;
}

function riskTone(score) {
  if (score >= 70) return "high";
  if (score >= 35) return "medium";
  if (score >= 12) return "low";
  return "quiet";
}

function rainSummary(score) {
  if (score >= 70) return "hög";
  if (score >= 35) return "måttlig";
  if (score >= 12) return "låg";
  return "lugn";
}

function thunderSummary(score) {
  if (score >= 70) return "hög";
  if (score >= 35) return "måttlig";
  if (score >= 12) return "låg";
  return "lugn";
}

function warningSummaries(features) {
  const seen = new Set();
  return features
    .map((feature) => feature.properties)
    .filter((warning) => {
      const key = `${warning.event}-${warning.areaName}-${warning.level}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 4);
}

function WarningDisclosure({ isOpen, onToggle, status, warnings }) {
  const summaries = warningSummaries(warnings);
  const isUnavailable = status === "error";
  const summaryText = isUnavailable && !warnings.length ? "SMHI saknas" : `${warnings.length} varningar`;

  return (
    <details className="warning-disclosure" onToggle={(event) => onToggle(event.currentTarget.open)} open={isOpen}>
      <summary>
        <AlertTriangle size={16} />
        <span>{summaryText}</span>
        <ChevronDown size={15} />
      </summary>
      <div className="warning-popover">
        {summaries.length ? (
          <>
            {summaries.map((warning) => (
              <div className="warning-row" key={`${warning.id}-${warning.areaName}`}>
                <strong>{warning.level}</strong>
                <span>{warning.event}</span>
                <em>{warning.areaName}</em>
              </div>
            ))}
            {isUnavailable ? (
              <span className="warning-empty">Senaste kända varningar visas. SMHI svarar inte just nu.</span>
            ) : null}
          </>
        ) : isUnavailable ? (
          <span className="warning-empty">SMHI-varningar kunde inte hämtas just nu</span>
        ) : (
          <span className="warning-empty">Inga aktiva SMHI-varningar</span>
        )}
        <a className="smhi-link" href="https://www.smhi.se/vader" rel="noreferrer" target="_blank">
          Läs mer hos SMHI
        </a>
      </div>
    </details>
  );
}

function App() {
  const mapRef = useRef(null);
  const mapContainerRef = useRef(null);
  const [status, setStatus] = useState("Laddar");
  const [styleReady, setStyleReady] = useState(false);
  const [radar, setRadar] = useState({ host: "", frames: [] });
  const [forecast, setForecast] = useState({ times: [], points: [] });
  const [warnings, setWarnings] = useState(() => readCachedWarnings());
  const [warningsStatus, setWarningsStatus] = useState(() => (readCachedWarnings().length ? "stale" : "loading"));
  const [layers, setLayers] = useState({ rain: true, thunder: true });
  const [warningsOpen, setWarningsOpen] = useState(false);
  const [timeOffset, setTimeOffset] = useState(0);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(null);
  const timelineTouchedRef = useRef(false);
  const [localTarget, setLocalTarget] = useState({
    label: "Kartans mitt",
    lat: SWEDEN_CENTER[1],
    lon: SWEDEN_CENTER[0],
  });

  const timelineSteps = useMemo(() => buildTimelineSteps(radar, forecast), [forecast, radar]);
  const nowIndex = Math.max((radar.frames?.length ?? 1) - 1, 0);
  const maxTimeCursor = Math.max(timelineSteps.length - 1, 0);
  const minTimeOffset = -nowIndex;
  const maxTimeOffset = maxTimeCursor - nowIndex;
  const boundedTimeOffset = Math.min(Math.max(timeOffset, minTimeOffset), maxTimeOffset);
  const boundedTimeCursor = clampIndex(nowIndex + boundedTimeOffset, timelineSteps.length);
  const activeStep = timelineSteps[boundedTimeCursor] ?? {
    type: "now",
    label: "Nu",
    radarFrame: null,
    forecastIndex: 0,
  };
  const activeForecastIndex = clampIndex(activeStep.forecastIndex ?? 0, forecast.times.length);
  const activeRadarFrame = activeStep.radarFrame;
  const isHistoryStep = activeStep.type === "radar";
  const isForecastStep = activeStep.type === "forecast" || activeStep.type === "now";

  const activeRadarUrl = useMemo(() => {
    if (!radar.host || !activeRadarFrame) return null;
    return `${radar.host}${activeRadarFrame.path}/256/{z}/{x}/{y}/4/1_1.png`;
  }, [radar.host, activeRadarFrame]);

  const localRisk = useMemo(
    () => getLocalRisk(forecast, activeForecastIndex, localTarget),
    [activeForecastIndex, forecast, localTarget],
  );

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: "https://tiles.openfreemap.org/styles/positron",
      center: SWEDEN_CENTER,
      zoom: 4.25,
      minZoom: 3,
      maxZoom: 12,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), "bottom-right");
    map.fitBounds(SWEDEN_BOUNDS, { padding: 40, duration: 0 });
    mapRef.current = map;

    map.on("load", () => {
      setStyleReady(true);
      setStatus("Redo");
    });
    map.on("moveend", () => {
      setLocalTarget((current) =>
        current.label === "Min plats" ? current : { label: "Kartans mitt", ...getMapCenter(map) },
      );
    });
    map.on("error", () => setStatus("Kartan kunde inte laddas"));

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadData() {
      setStatus("Hämtar data");
      setWarningsStatus((current) => (current === "ready" ? current : "loading"));
      const radarResult = fetchRadarFrames()
        .then((value) => {
          if (!cancelled) setRadar({ host: value.host, frames: value.frames });
          return true;
        })
        .catch(() => false);
      const forecastResult = fetchForecast()
        .then((value) => {
          if (!cancelled) setForecast(value);
          return true;
        })
        .catch(() => false);
      const warningsResult = fetchSmhiWarnings()
        .then((value) => {
          if (!cancelled) {
            setWarnings(value);
            writeCachedWarnings(value);
            setWarningsStatus("ready");
          }
          return true;
        })
        .catch(() => {
          if (!cancelled) setWarningsStatus("error");
          return false;
        });

      const [hasRadar, hasForecast, hasWarnings] = await Promise.all([radarResult, forecastResult, warningsResult]);

      if (cancelled) return;

      const failures = [
        hasRadar ? null : "radar",
        hasForecast ? null : "prognos",
        hasWarnings ? null : "SMHI",
      ].filter(Boolean);

      setUpdatedAt(new Date());
      setStatus(failures.length ? `${failures.join(", ")} saknas` : "Redo");
    }

    loadData();
    const timer = window.setInterval(loadData, 5 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!timelineSteps.length) return;

    setTimeOffset((current) => {
      if (!timelineTouchedRef.current) return 0;
      return Math.min(Math.max(current, -nowIndex), maxTimeCursor - nowIndex);
    });
  }, [maxTimeCursor, nowIndex, timelineSteps.length]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReady || !map.isStyleLoaded()) return;

    const rainCollection = buildRiskCollection(forecast, activeForecastIndex, "rain");
    const thunderCollection = buildRiskCollection(forecast, activeForecastIndex, "thunder");
    const warningCollection = {
      type: "FeatureCollection",
      features: warnings,
    };

    if (map.getSource("rain-risk")) {
      map.getSource("rain-risk").setData(rainCollection);
    } else {
      map.addSource("rain-risk", { type: "geojson", data: rainCollection });
      map.addLayer({
        id: "rain-risk-heat",
        type: "heatmap",
        source: "rain-risk",
        layout: {
          visibility: layers.rain && isForecastStep ? "visible" : "none",
        },
        paint: {
          "heatmap-weight": ["interpolate", ["linear"], ["get", "score"], 0, 0, 25, 0.18, 60, 0.68, 100, 1],
          "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 3, 0.45, 7, 1.05, 10, 1.6],
          "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 3, 30, 5, 54, 8, 82, 11, 112],
          "heatmap-opacity": 0.58,
          "heatmap-color": [
            "interpolate",
            ["linear"],
            ["heatmap-density"],
            0,
            "rgba(255, 255, 255, 0)",
            0.24,
            "rgba(118, 188, 255, 0.2)",
            0.48,
            "rgba(64, 145, 255, 0.46)",
            0.76,
            "rgba(33, 99, 210, 0.7)",
            1,
            "rgba(20, 55, 140, 0.84)",
          ],
        },
      });
    }

    if (map.getSource("thunder-risk")) {
      map.getSource("thunder-risk").setData(thunderCollection);
    } else {
      map.addSource("thunder-risk", { type: "geojson", data: thunderCollection });
      map.addLayer({
        id: "thunder-risk-heat",
        type: "heatmap",
        source: "thunder-risk",
        layout: {
          visibility: layers.thunder && isForecastStep ? "visible" : "none",
        },
        paint: {
          "heatmap-weight": ["interpolate", ["linear"], ["get", "score"], 0, 0, 25, 0.22, 65, 0.78, 100, 1],
          "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 3, 0.72, 6, 1.45, 9, 2.0],
          "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 3, 54, 5, 96, 7, 140, 10, 190],
          "heatmap-opacity": 0.78,
          "heatmap-color": [
            "interpolate",
            ["linear"],
            ["heatmap-density"],
            0,
            "rgba(255, 255, 255, 0)",
            0.14,
            "rgba(255, 220, 90, 0.18)",
            0.34,
            "rgba(255, 190, 11, 0.4)",
            0.58,
            "rgba(255, 120, 43, 0.62)",
            0.82,
            "rgba(218, 41, 28, 0.78)",
            1,
            "rgba(118, 19, 8, 0.86)",
          ],
        },
      });
    }

    if (map.getSource("smhi-warnings")) {
      map.getSource("smhi-warnings").setData(warningCollection);
    } else {
      map.addSource("smhi-warnings", { type: "geojson", data: warningCollection });
      map.addLayer({
        id: "smhi-warning-fill",
        type: "fill",
        source: "smhi-warnings",
        layout: {
          visibility: warningsOpen ? "visible" : "none",
        },
        paint: {
          "fill-color": warningColorExpression(0.11),
          "fill-opacity": 1,
        },
      });
      map.addLayer({
        id: "smhi-warning-line",
        type: "line",
        source: "smhi-warnings",
        layout: {
          visibility: warningsOpen ? "visible" : "none",
        },
        paint: {
          "line-color": warningColorExpression(0.72),
          "line-width": 0.95,
        },
      });
    }
  }, [activeForecastIndex, forecast, isForecastStep, layers.rain, layers.thunder, styleReady, warnings, warningsOpen]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReady || !activeRadarUrl) return;

    if (map.getLayer("rainviewer-radar")) map.removeLayer("rainviewer-radar");
    if (map.getSource("rainviewer-radar")) map.removeSource("rainviewer-radar");

    map.addSource("rainviewer-radar", {
      type: "raster",
      tiles: [activeRadarUrl],
      tileSize: 256,
      maxzoom: 7,
      attribution: "Weather data by RainViewer",
    });
    map.addLayer({
      id: "rainviewer-radar",
      type: "raster",
      source: "rainviewer-radar",
      paint: {
        "raster-opacity": layers.rain ? (isHistoryStep ? 0.64 : 0.16) : 0,
        "raster-fade-duration": 240,
      },
    });
  }, [activeRadarUrl, isHistoryStep, layers.rain, styleReady]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (map.getLayer("rain-risk-heat")) {
      map.setLayoutProperty("rain-risk-heat", "visibility", layers.rain && isForecastStep ? "visible" : "none");
    }
    if (map.getLayer("rainviewer-radar")) {
      map.setPaintProperty("rainviewer-radar", "raster-opacity", layers.rain ? (isHistoryStep ? 0.64 : 0.16) : 0);
    }
    if (map.getLayer("thunder-risk-heat")) {
      map.setLayoutProperty("thunder-risk-heat", "visibility", layers.thunder && isForecastStep ? "visible" : "none");
    }
    for (const layer of ["smhi-warning-fill", "smhi-warning-line"]) {
      if (map.getLayer(layer)) {
        map.setLayoutProperty(layer, "visibility", warningsOpen ? "visible" : "none");
      }
    }
  }, [isForecastStep, isHistoryStep, layers, warningsOpen]);

  function toggleLayer(layer) {
    setLayers((current) => ({ ...current, [layer]: !current[layer] }));
  }

  function locateSweden() {
    mapRef.current?.fitBounds(SWEDEN_BOUNDS, { padding: 40, duration: 700 });
  }

  function locateUser() {
    if (!navigator.geolocation) {
      setStatus("Position stöds inte");
      return;
    }

    setStatus("Hämtar position");
    navigator.geolocation.getCurrentPosition(
      (position) => {
        mapRef.current?.flyTo({
          center: [position.coords.longitude, position.coords.latitude],
          zoom: 7,
          duration: 900,
        });
        setLocalTarget({
          label: "Min plats",
          lat: position.coords.latitude,
          lon: position.coords.longitude,
        });
        setStatus("Redo");
      },
      () => setStatus("Kunde inte hämta position"),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  const selectedLabel = activeStep.label;
  const nowDotPosition = maxTimeCursor > 0 ? (nowIndex / maxTimeCursor) * 100 : 0;

  return (
    <main className={`app-shell ${panelCollapsed ? "panel-collapsed" : ""}`}>
      <div ref={mapContainerRef} className="map" aria-label="Karta över Sverige med radar" />

      <section className="brand-bar">
        <div className="brand-mark" aria-label="Radar">
          <Zap size={17} />
          <span>Radar</span>
        </div>
        {statusText(status) ? <span className="status-text">{statusText(status)}</span> : null}
      </section>

      <section className="signal-strip" aria-label="Lokal beredskap">
        <div className="local-risks" title={localTarget.label}>
          <span className={`risk-chip ${riskTone(localRisk.rain)}`}>
            <CloudRain size={15} />
            <strong>{localRisk.rain}%</strong>
            <em>{rainSummary(localRisk.rain)}</em>
          </span>
          <span className={`risk-chip ${riskTone(localRisk.thunder)}`}>
            <Zap size={15} />
            <strong>{localRisk.thunder}%</strong>
            <em>{thunderSummary(localRisk.thunder)}</em>
          </span>
        </div>
        <WarningDisclosure
          isOpen={warningsOpen}
          onToggle={setWarningsOpen}
          status={warningsStatus}
          warnings={warnings}
        />
      </section>

      <section className={`panel panel-bottom ${panelCollapsed ? "collapsed" : ""}`}>
        <button
          type="button"
          className="panel-toggle"
          onClick={() => setPanelCollapsed((value) => !value)}
          aria-label={panelCollapsed ? "Visa tidskontroller" : "Minimera tidskontroller"}
          title={panelCollapsed ? "Visa tidskontroller" : "Minimera tidskontroller"}
        >
          <ChevronDown size={18} />
        </button>

        <div className="timeline panel-content">
          <div>
            <p className="label">Tid och otid</p>
            <strong>{selectedLabel}</strong>
          </div>
          <div className="time-axis">
            <input
              type="range"
              min="0"
              max={maxTimeCursor}
              step="1"
              value={boundedTimeCursor}
              onChange={(event) => {
                timelineTouchedRef.current = true;
                setTimeOffset(Number(event.target.value) - nowIndex);
              }}
              aria-label="Välj tid"
            />
            {maxTimeCursor > 0 ? (
              <span
                className="now-dot"
                style={{ left: `${nowDotPosition}%` }}
                title="Nu"
              />
            ) : null}
          </div>
        </div>

        <div className="controls panel-content" aria-label="Kartlager">
          <button
            type="button"
            className={layers.rain ? "active" : ""}
            onClick={() => toggleLayer("rain")}
            title="Visa regnrisk"
          >
            <CloudRain size={18} />
            <span>Regn</span>
          </button>
          <button
            type="button"
            className={layers.thunder ? "active" : ""}
            onClick={() => toggleLayer("thunder")}
            title="Visa åskrisk"
          >
            <Zap size={18} />
            <span>Åska</span>
          </button>
          <button type="button" onClick={locateUser} title="Gå till min position">
            <MapPin size={18} />
            <span>Min plats</span>
          </button>
          <button type="button" onClick={locateSweden} title="Visa Sverige">
            <Crosshair size={18} />
            <span>Sverige</span>
          </button>
        </div>

        <div className="meta panel-content">
          <span>Radarhistorik + prognos 0-8 h</span>
          <span>RainViewer</span>
          <span>Open-Meteo</span>
          <span>SMHI</span>
          <span>{updatedAt ? `Uppdaterad ${timeLabel(updatedAt)}` : "Ingen data ännu"}</span>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
