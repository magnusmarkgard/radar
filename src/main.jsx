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

const STATIONS = [
  { name: "Malmö", lat: 55.61, lon: 13.0 },
  { name: "Göteborg", lat: 57.71, lon: 11.97 },
  { name: "Jönköping", lat: 57.78, lon: 14.16 },
  { name: "Stockholm", lat: 59.33, lon: 18.06 },
  { name: "Karlstad", lat: 59.38, lon: 13.5 },
  { name: "Östersund", lat: 63.18, lon: 14.64 },
  { name: "Sundsvall", lat: 62.39, lon: 17.31 },
  { name: "Umeå", lat: 63.83, lon: 20.26 },
  { name: "Luleå", lat: 65.58, lon: 22.15 },
  { name: "Kiruna", lat: 67.86, lon: 20.23 },
];

function classifyRisk(cape = 0, lightningPotential = 0) {
  const score = Math.max(lightningPotential * 18, Math.min(cape / 35, 100));
  if (score >= 55) return { label: "Hög", score, color: "#ff6b35" };
  if (score >= 25) return { label: "Måttlig", score, color: "#ffbe0b" };
  if (score >= 8) return { label: "Låg", score, color: "#3a86ff" };
  return { label: "Minimal", score, color: "#8e9aaf" };
}

async function fetchRadarFrames() {
  const response = await fetch("https://api.rainviewer.com/public/weather-maps.json");
  if (!response.ok) throw new Error("Kunde inte hämta radar");
  const data = await response.json();
  const frames = [...(data.radar?.past ?? []), ...(data.radar?.nowcast ?? [])];
  return { host: data.host, frames };
}

async function fetchThunderRisk() {
  const latitude = STATIONS.map((station) => station.lat).join(",");
  const longitude = STATIONS.map((station) => station.lon).join(",");
  const params = new URLSearchParams({
    latitude,
    longitude,
    minutely_15: "lightning_potential,cape",
    forecast_minutely_15: "8",
    timezone: "Europe/Stockholm",
  });

  const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
  if (!response.ok) throw new Error("Kunde inte hämta åskrisk");
  const payload = await response.json();
  const results = Array.isArray(payload) ? payload : [payload];

  return results.map((item, index) => {
    const capeValues = item.minutely_15?.cape ?? [];
    const lpiValues = item.minutely_15?.lightning_potential ?? [];
    const cape = Math.max(0, ...capeValues.filter(Number.isFinite));
    const lightningPotential = Math.max(0, ...lpiValues.filter(Number.isFinite));
    const risk = classifyRisk(cape, lightningPotential);
    const station = STATIONS[index];

    return {
      type: "Feature",
      geometry: { type: "Point", coordinates: [station.lon, station.lat] },
      properties: {
        name: station.name,
        cape: Math.round(cape),
        lightningPotential: Number(lightningPotential.toFixed(1)),
        risk: risk.label,
        score: Math.round(risk.score),
        color: risk.color,
      },
    };
  });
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
  const [layers, setLayers] = useState({ radar: true, thunder: true, warnings: true });
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(null);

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
        const [radarData, riskFeatures, warningFeatures] = await Promise.all([
          fetchRadarFrames(),
          fetchThunderRisk(),
          fetchSmhiWarnings(),
        ]);

        if (cancelled) return;

        setRadar({
          host: radarData.host,
          frames: radarData.frames,
          index: Math.max(0, radarData.frames.length - 1),
        });

        const map = mapRef.current;
        const riskCollection = {
          type: "FeatureCollection",
          features: riskFeatures,
        };
        const warningCollection = {
          type: "FeatureCollection",
          features: warningFeatures,
        };

        if (map?.getSource("thunder-risk")) {
          map.getSource("thunder-risk").setData(riskCollection);
        } else if (map?.isStyleLoaded()) {
          map.addSource("thunder-risk", {
            type: "geojson",
            data: riskCollection,
          });
          map.addLayer({
            id: "thunder-risk-glow",
            type: "circle",
            source: "thunder-risk",
            paint: {
              "circle-color": ["get", "color"],
              "circle-opacity": 0.14,
              "circle-radius": ["interpolate", ["linear"], ["get", "score"], 0, 18, 80, 52],
              "circle-blur": 0.8,
            },
          });
          map.addLayer({
            id: "thunder-risk-points",
            type: "circle",
            source: "thunder-risk",
            paint: {
              "circle-color": ["get", "color"],
              "circle-opacity": 0.86,
              "circle-radius": ["interpolate", ["linear"], ["get", "score"], 0, 5, 80, 12],
              "circle-stroke-color": "#ffffff",
              "circle-stroke-width": 1.4,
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
            "thunder-risk-glow",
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
            "thunder-risk-glow",
          );
        }

        setUpdatedAt(new Date());
        setStatus("Live");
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
      map.setPaintProperty("rainviewer-radar", "raster-opacity", layers.radar ? 0.72 : 0);
    }
    for (const layer of ["thunder-risk-glow", "thunder-risk-points"]) {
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
        setStatus("Live");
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
          <h1>Åska och nederbörd över Sverige</h1>
        </div>
        <div className="status-pill">
          {status === "Live" ? <Zap size={15} /> : <LoaderCircle className="spin" size={15} />}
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
            <p className="label">Radarbild</p>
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
            className={layers.radar ? "active" : ""}
            onClick={() => toggleLayer("radar")}
            title="Visa radar"
          >
            <CloudRain size={18} />
            <span>Nederbörd</span>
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
          <span>RainViewer radar</span>
          <span>Open-Meteo åskrisk</span>
          <span>SMHI varningar</span>
          <span>{updatedAt ? `Uppdaterad ${timeLabel(updatedAt.getTime() / 1000)}` : "Ingen data ännu"}</span>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
