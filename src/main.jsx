import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AlertTriangle,
  ChevronDown,
  CloudRain,
  Crosshair,
  LoaderCircle,
  MapPin,
  Radar,
  Sparkles,
  Wind,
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

const THUNDER_GRID = [
  55.5, 57.0, 58.5, 60.0, 61.5, 63.0, 64.5, 66.0, 67.5,
].flatMap((lat) =>
  [10.5, 12.5, 14.5, 16.5, 18.5, 20.5, 22.5, 24.5].map((lon) => ({
    name: `${lat.toFixed(1)}, ${lon.toFixed(1)}`,
    lat,
    lon,
  })),
);

function classifyRisk(cape = 0, lightningPotential = 0) {
  const capeScore = Math.min(cape / 22, 100);
  const lpiScore = lightningPotential ? lightningPotential * 22 : 0;
  const score = Math.max(capeScore, lpiScore);

  if (score >= 62) return { label: "Hög", score };
  if (score >= 32) return { label: "Måttlig", score };
  if (score >= 12) return { label: "Låg", score };
  return { label: "Minimal", score };
}

function classifyRainRisk(precipitation = 0, probability = 0) {
  const score = Math.max(probability, Math.min(precipitation * 28, 100));

  if (score >= 70) return { label: "Hög", score };
  if (score >= 40) return { label: "Måttlig", score };
  if (score >= 15) return { label: "Låg", score };
  return { label: "Minimal", score };
}

async function fetchRadarFrames() {
  const response = await fetch("https://api.rainviewer.com/public/weather-maps.json");
  if (!response.ok) throw new Error("Kunde inte hämta radar");
  const data = await response.json();
  const frames = [...(data.radar?.past ?? []), ...(data.radar?.nowcast ?? [])];
  return { host: data.host, frames };
}

async function fetchForecastRisks() {
  const latitude = THUNDER_GRID.map((point) => point.lat).join(",");
  const longitude = THUNDER_GRID.map((point) => point.lon).join(",");
  const params = new URLSearchParams({
    latitude,
    longitude,
    hourly: "precipitation,precipitation_probability,cape,wind_gusts_10m",
    forecast_hours: "8",
    timezone: "Europe/Stockholm",
  });

  const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
  if (!response.ok) throw new Error("Kunde inte hämta prognosrisk");
  const payload = await response.json();
  const results = Array.isArray(payload) ? payload : [payload];

  const features = results.map((item, index) => {
    const precipitationValues = item.hourly?.precipitation ?? [];
    const probabilityValues = item.hourly?.precipitation_probability ?? [];
    const capeValues = item.hourly?.cape ?? [];
    const gustValues = item.hourly?.wind_gusts_10m ?? [];
    const precipitation = Math.max(0, ...precipitationValues.filter(Number.isFinite));
    const precipitationProbability = Math.max(0, ...probabilityValues.filter(Number.isFinite));
    const cape = Math.max(0, ...capeValues.filter(Number.isFinite));
    const windGust = Math.max(0, ...gustValues.filter(Number.isFinite));
    const thunderRisk = classifyRisk(cape);
    const rainRisk = classifyRainRisk(precipitation, precipitationProbability);
    const point = THUNDER_GRID[index];

    return {
      type: "Feature",
      geometry: { type: "Point", coordinates: [point.lon, point.lat] },
      properties: {
        name: point.name,
        cape: Math.round(cape),
        precipitation: Number(precipitation.toFixed(1)),
        precipitationProbability: Math.round(precipitationProbability),
        windGust: Math.round(windGust),
        rainRisk: rainRisk.label,
        rainScore: Math.round(rainRisk.score),
        thunderRisk: thunderRisk.label,
        thunderScore: Math.round(thunderRisk.score),
      },
    };
  });

  return {
    rain: features.map((feature) => ({
      ...feature,
      properties: {
        ...feature.properties,
        score: feature.properties.rainScore,
        risk: feature.properties.rainRisk,
      },
    })),
    thunder: features.map((feature) => ({
      ...feature,
      properties: {
        ...feature.properties,
        score: feature.properties.thunderScore,
        risk: feature.properties.thunderRisk,
      },
    })),
  };
}

async function fetchSmhiWarnings() {
  const response = await fetch("https://opendata-download-warnings.smhi.se/ibww/api/version/1/warning.json");
  if (!response.ok) throw new Error("Kunde inte hämta SMHI-varningar");
  const warnings = await response.json();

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

function timeLabel(unixSeconds) {
  return new Intl.DateTimeFormat("sv-SE", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(unixSeconds * 1000));
}

function App() {
  const mapRef = useRef(null);
  const mapContainerRef = useRef(null);
  const [status, setStatus] = useState("Laddar karta");
  const [radar, setRadar] = useState({ host: "", frames: [], index: 0 });
  const [layers, setLayers] = useState({ radar: false, rain: true, thunder: true, warnings: true });
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [summary, setSummary] = useState({
    warnings: 0,
    rainScore: 0,
    thunderScore: 0,
  });

  const activeFrame = radar.frames[radar.index];
  const activeRadarUrl = useMemo(() => {
    if (!radar.host || !activeFrame) return null;
    return `${radar.host}${activeFrame.path}/256/{z}/{x}/{y}/4/1_1.png`;
  }, [radar.host, activeFrame]);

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

    map.on("load", () => setStatus("Kartan är redo"));
    map.on("error", () => setStatus("Kartan kunde inte laddas"));

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadData() {
      try {
        setStatus("Hämtar väderdata");
        const [radarData, forecastRisks, warningFeatures] = await Promise.all([
          fetchRadarFrames(),
          fetchForecastRisks(),
          fetchSmhiWarnings(),
        ]);

        if (cancelled) return;

        setRadar({
          host: radarData.host,
          frames: radarData.frames,
          index: Math.max(0, radarData.frames.length - 1),
        });

        const map = mapRef.current;
        const rainCollection = {
          type: "FeatureCollection",
          features: forecastRisks.rain,
        };
        const thunderCollection = {
          type: "FeatureCollection",
          features: forecastRisks.thunder,
        };
        const warningCollection = {
          type: "FeatureCollection",
          features: warningFeatures,
        };

        if (map?.getSource("rain-risk")) {
          map.getSource("rain-risk").setData(rainCollection);
        } else if (map?.isStyleLoaded()) {
          map.addSource("rain-risk", {
            type: "geojson",
            data: rainCollection,
          });
          map.addLayer({
            id: "rain-risk-heat",
            type: "heatmap",
            source: "rain-risk",
            paint: {
              "heatmap-weight": ["interpolate", ["linear"], ["get", "score"], 0, 0, 25, 0.18, 60, 0.68, 100, 1],
              "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 3, 0.45, 7, 1.05, 10, 1.6],
              "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 3, 30, 5, 54, 8, 82, 11, 112],
              "heatmap-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.42, 8, 0.64, 11, 0.38],
              "heatmap-color": [
                "interpolate",
                ["linear"],
                ["heatmap-density"],
                0,
                "rgba(255, 255, 255, 0)",
                0.2,
                "rgba(118, 188, 255, 0.2)",
                0.42,
                "rgba(64, 145, 255, 0.45)",
                0.72,
                "rgba(33, 99, 210, 0.68)",
                1,
                "rgba(20, 55, 140, 0.82)",
              ],
            },
          });
        }

        if (map?.getSource("thunder-risk")) {
          map.getSource("thunder-risk").setData(thunderCollection);
        } else if (map?.isStyleLoaded()) {
          map.addSource("thunder-risk", {
            type: "geojson",
            data: thunderCollection,
          });
          map.addLayer({
            id: "thunder-risk-heat",
            type: "heatmap",
            source: "thunder-risk",
            paint: {
              "heatmap-weight": ["interpolate", ["linear"], ["get", "score"], 0, 0, 25, 0.22, 65, 0.78, 100, 1],
              "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 3, 0.55, 7, 1.2, 10, 1.8],
              "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 3, 32, 5, 58, 8, 88, 11, 118],
              "heatmap-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.52, 8, 0.72, 11, 0.42],
              "heatmap-color": [
                "interpolate",
                ["linear"],
                ["heatmap-density"],
                0,
                "rgba(255, 255, 255, 0)",
                0.18,
                "rgba(255, 220, 90, 0.22)",
                0.38,
                "rgba(255, 190, 11, 0.46)",
                0.62,
                "rgba(255, 120, 43, 0.68)",
                0.86,
                "rgba(218, 41, 28, 0.82)",
                1,
                "rgba(118, 19, 8, 0.9)",
              ],
            },
          });
          map.addLayer({
            id: "thunder-risk-core",
            type: "circle",
            source: "thunder-risk",
            filter: [">=", ["get", "score"], 28],
            paint: {
              "circle-color": [
                "interpolate",
                ["linear"],
                ["get", "score"],
                28,
                "#ffcf33",
                58,
                "#ff7a1a",
                82,
                "#d9291c",
              ],
              "circle-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.18, 7, 0.48, 10, 0.66],
              "circle-radius": ["interpolate", ["linear"], ["zoom"], 3, 8, 7, 16, 10, 22],
              "circle-blur": 0.35,
            },
          });
        }

        if (map?.getSource("smhi-warnings")) {
          map.getSource("smhi-warnings").setData(warningCollection);
        } else if (map?.isStyleLoaded()) {
          map.addSource("smhi-warnings", {
            type: "geojson",
            data: warningCollection,
          });
          map.addLayer(
            {
              id: "smhi-warning-fill",
              type: "fill",
              source: "smhi-warnings",
              paint: {
                "fill-color": warningColorExpression(0.24),
                "fill-opacity": 1,
              },
            },
            "thunder-risk-heat",
          );
          map.addLayer(
            {
              id: "smhi-warning-line",
              type: "line",
              source: "smhi-warnings",
              paint: {
                "line-color": warningColorExpression(0.9),
                "line-width": 1.2,
              },
            },
            "thunder-risk-heat",
          );
        }

        setSummary({
          warnings: warningFeatures.length,
          rainScore: Math.max(0, ...forecastRisks.rain.map((feature) => feature.properties.score)),
          thunderScore: Math.max(0, ...forecastRisks.thunder.map((feature) => feature.properties.score)),
        });
        setUpdatedAt(new Date());
        setStatus("Beredskap");
      } catch (error) {
        setStatus(error.message);
        const map = mapRef.current;
        if (map?.getSource("smhi-warnings")) {
          map.getSource("smhi-warnings").setData(EMPTY_FEATURE_COLLECTION);
        }
      }
    }

    const map = mapRef.current;
    if (map?.loaded()) loadData();
    else map?.once("load", loadData);

    const timer = window.setInterval(loadData, 5 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !activeRadarUrl) return;

    if (map.getLayer("rainviewer-radar")) {
      map.removeLayer("rainviewer-radar");
    }
    if (map.getSource("rainviewer-radar")) {
      map.removeSource("rainviewer-radar");
    }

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
        "raster-opacity": layers.radar ? 0.72 : 0,
        "raster-fade-duration": 240,
      },
    });
  }, [activeRadarUrl, layers.radar]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (map.getLayer("rainviewer-radar")) {
      map.setPaintProperty("rainviewer-radar", "raster-opacity", layers.radar ? 0.6 : 0);
    }
    if (map.getLayer("rain-risk-heat")) {
      map.setLayoutProperty("rain-risk-heat", "visibility", layers.rain ? "visible" : "none");
    }
    for (const layer of ["thunder-risk-heat", "thunder-risk-core"]) {
      if (map.getLayer(layer)) {
        map.setLayoutProperty(layer, "visibility", layers.thunder ? "visible" : "none");
      }
    }
    for (const layer of ["smhi-warning-fill", "smhi-warning-line"]) {
      if (map.getLayer(layer)) {
        map.setLayoutProperty(layer, "visibility", layers.warnings ? "visible" : "none");
      }
    }
  }, [layers]);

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
        setStatus("Beredskap");
      },
      () => setStatus("Kunde inte hämta position"),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  return (
    <main className={`app-shell ${panelCollapsed ? "panel-collapsed" : ""}`}>
      <div ref={mapContainerRef} className="map" aria-label="Karta över Sverige med radar" />

      <section className="panel panel-top">
        <div>
          <p className="eyebrow">Radar</p>
          <h1>Väderberedskap för Sverige</h1>
          <div className="summary-strip" aria-label="Sammanfattning">
            <span>{summary.warnings} SMHI-varningar</span>
            <span>Regnrisk {summary.rainScore}%</span>
            <span>Åskrisk {summary.thunderScore}%</span>
          </div>
        </div>
        <div className="status-pill">
          {status === "Beredskap" ? <AlertTriangle size={15} /> : <LoaderCircle className="spin" size={15} />}
          <span>{status}</span>
        </div>
      </section>

      <section className={`panel panel-bottom ${panelCollapsed ? "collapsed" : ""}`}>
        <button
          type="button"
          className="panel-toggle"
          onClick={() => setPanelCollapsed((value) => !value)}
          aria-label={panelCollapsed ? "Visa lagerpanelen" : "Minimera lagerpanelen"}
          title={panelCollapsed ? "Visa lagerpanelen" : "Minimera lagerpanelen"}
        >
          <ChevronDown size={18} />
        </button>

        <div className="timeline panel-content">
          <div>
            <p className="label">Senaste radar</p>
            <strong>{activeFrame ? timeLabel(activeFrame.time) : "Väntar"}</strong>
          </div>
          <input
            type="range"
            min="0"
            max={Math.max(0, radar.frames.length - 1)}
            value={radar.index}
            onChange={(event) =>
              setRadar((current) => ({ ...current, index: Number(event.target.value) }))
            }
            aria-label="Välj radartid"
          />
        </div>

        <div className="controls panel-content" aria-label="Kartlager">
          <button
            type="button"
            className={layers.rain ? "active" : ""}
            onClick={() => toggleLayer("rain")}
            title="Visa regnrisk kommande timmar"
          >
            <CloudRain size={18} />
            <span>Regnrisk</span>
          </button>
          <button
            type="button"
            className={layers.radar ? "active" : ""}
            onClick={() => toggleLayer("radar")}
            title="Visa senaste radarbilder"
          >
            <Radar size={18} />
            <span>Radar</span>
          </button>
          <button
            type="button"
            className={layers.thunder ? "active" : ""}
            onClick={() => toggleLayer("thunder")}
            title="Visa åskrisk"
          >
            <Zap size={18} />
            <span>Åskrisk</span>
          </button>
          <button
            type="button"
            className={layers.warnings ? "active" : ""}
            onClick={() => toggleLayer("warnings")}
            title="Visa SMHI-varningar"
          >
            <AlertTriangle size={18} />
            <span>Varningar</span>
          </button>
          <button type="button" disabled title="Vindlager kommer senare">
            <Wind size={18} />
            <span>Vind</span>
          </button>
          <button type="button" disabled title="Norrskenslager kommer senare">
            <Sparkles size={18} />
            <span>Norrsken</span>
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
          <span>Open-Meteo prognosrisk 0-8 h</span>
          <span>RainViewer senaste radar</span>
          <span>Ej liveblixtar</span>
          <span>SMHI varningar</span>
          <span>{updatedAt ? `Uppdaterad ${timeLabel(updatedAt.getTime() / 1000)}` : "Ingen data ännu"}</span>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
