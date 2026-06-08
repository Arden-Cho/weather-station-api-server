const schemaPromise = fetchJson("/api/schema");

const metricCards = document.getElementById("metric-cards");
const chartGrid = document.getElementById("chart-grid");
const statusPanel = document.getElementById("status-panel");
const payloadTable = document.getElementById("payload-table");
const updatedAt = document.getElementById("updated-at");
const statusDot = document.getElementById("status-dot");
const historyMeta = document.getElementById("history-meta");
const heroSubtitle = document.getElementById("hero-subtitle");
const historyRangeButtons = Array.from(document.querySelectorAll("[data-history-range]"));

let schema = null;
let historyCache = [];
let activeHistoryRange = "6h";
let chartInstances = new Map();
const chartPalette = {
  temperature: "#0d6efd",
  humidity: "#198754",
  heat_index: "#fd7e14",
  dew_point: "#6f42c1",
};
const historyRangeHours = {
  "1h": 1,
  "6h": 6,
  "24h": 24,
  all: null,
};

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`${url} failed with ${response.status}`);
  }
  return response.json();
}

function formatValue(value, precision = null, unit = "") {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  if (typeof value === "number") {
    const formatted = precision === null
      ? (Number.isInteger(value) ? String(value) : value.toFixed(value >= 100 ? 0 : 2))
      : value.toFixed(precision);
    return unit ? `${formatted} ${unit}` : formatted;
  }
  return String(value);
}

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function latestAgeLabel(receivedAt) {
  if (!receivedAt) return "Waiting for samples";
  const ageMs = Date.now() - new Date(receivedAt).getTime();
  if (Number.isNaN(ageMs)) return "Unknown age";
  if (ageMs < 60_000) return `${Math.max(1, Math.round(ageMs / 1000))}s old`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m old`;
  return `${Math.round(ageMs / 3_600_000)}h old`;
}

function withAlpha(hex, alpha) {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!match) return hex;
  return `rgba(${parseInt(match[1], 16)}, ${parseInt(match[2], 16)}, ${parseInt(match[3], 16)}, ${alpha})`;
}

function describeConditions(sample) {
  const coreKeys = ["temperature", "humidity", "heat_index", "dew_point"];
  const hasAnyReading = sample && coreKeys.some((key) => sample[key] !== null && sample[key] !== undefined);
  if (!hasAnyReading) return "The station is still initializing, so readings are not available yet.";

  const temp = sample.temperature;
  const humidity = sample.humidity;
  const heatIndex = sample.heat_index;
  const dewPoint = sample.dew_point;
  const phrases = [];

  if (typeof temp === "number") {
    if (temp >= 30) phrases.push("hot");
    else if (temp >= 24) phrases.push("warm");
    else if (temp >= 18) phrases.push("mild");
    else phrases.push("cool");
  }

  if (typeof humidity === "number") {
    if (humidity >= 85) phrases.push("very humid");
    else if (humidity >= 70) phrases.push("humid");
    else if (humidity <= 35) phrases.push("dry");
  }

  if (typeof heatIndex === "number" && typeof temp === "number" && heatIndex > temp + 1) {
    phrases.push("feels hotter than the air temperature");
  }

  if (typeof dewPoint === "number" && typeof temp === "number" && dewPoint >= temp - 2) {
    phrases.push("the air is holding a lot of moisture");
  }

  const summary = phrases.length ? phrases.join(", ") : "steady";
  return `Current conditions are ${summary}, and the station is updating normally.`;
}

function renderMetrics(sample) {
  const cards = schema.metrics.filter((metric) => metric.cardable !== false).map((metric) => {
    const value = sample?.[metric.key];
    return `
      <div class="col-12 col-md-6 col-xxl-2">
        <div class="card shadow-sm h-100">
          <div class="card-body">
            <div class="text-uppercase small text-body-secondary mb-2">${metric.label}</div>
            <div class="metric-value fw-semibold">${formatValue(value, metric.precision, metric.unit)}</div>
            <div class="small text-body-secondary mt-2">${metric.description}</div>
          </div>
        </div>
      </div>
    `;
  });
  metricCards.innerHTML = cards.join("");
}

function setActiveHistoryRange(range) {
  activeHistoryRange = range;
  historyRangeButtons.forEach((button) => {
    const active = button.dataset.historyRange === range;
    button.classList.toggle("btn-primary", active);
    button.classList.toggle("btn-outline-secondary", !active);
  });
}

function rangeHours(range) {
  if (range === "all") return schema?.history?.max_range_hours ?? 168;
  return historyRangeHours[range] ?? historyRangeHours["6h"];
}

function pruneHistoryCache() {
  const hours = rangeHours(activeHistoryRange);
  const cutoff = Date.now() - (hours * 60 * 60 * 1000);
  historyCache = historyCache.filter((item) => {
    const timestamp = new Date(item.received_at).getTime();
    return !Number.isNaN(timestamp) && timestamp >= cutoff;
  });
}

function renderStatus(sample, historyCount, apiState) {
  const rows = [
    ["API", apiState],
    ["Sample age", latestAgeLabel(sample?.received_at)],
    ["Received at", formatTime(sample?.received_at)],
    ["History", `${historyCount} points`],
  ];
  statusPanel.innerHTML = rows.map(([label, value]) => `
    <div class="d-flex justify-content-between gap-3 py-2 border-bottom">
      <span class="field-name">${label}</span>
      <span class="fw-semibold text-end">${value}</span>
    </div>
  `).join("");
  statusDot.className = apiState === "Live" ? "status-dot is-live" : "status-dot";
}

function renderPayload(sample) {
  const entries = Object.entries(sample ?? {});
  payloadTable.innerHTML = entries.map(([key, value]) => `
    <tr>
      <td class="field-name">${key}</td>
      <td class="text-end">${typeof value === "object" ? JSON.stringify(value) : String(value)}</td>
    </tr>
  `).join("");
  updatedAt.textContent = sample?.received_at ? `Updated ${formatTime(sample.received_at)}` : "Waiting…";
}

function makeChartCard(group) {
  const column = document.createElement("div");
  column.className = "col-12";
  column.innerHTML = `
    <div class="card border chart-card">
      <div class="card-body">
        <div class="d-flex justify-content-between align-items-start mb-2">
          <div>
            <h3 class="h6 mb-1">${group.title}</h3>
            <p class="small text-body-secondary mb-0">${group.subtitle}</p>
          </div>
        </div>
        <div class="chart-shell">
          <canvas id="${group.id}"></canvas>
        </div>
      </div>
    </div>
  `;
  return column;
}

function seriesFor(group, history) {
  const labels = history.map((item) => {
    const date = new Date(item.received_at);
    return Number.isNaN(date.getTime()) ? item.received_at : date.toLocaleTimeString();
  });
  const metric = schema.metrics.find((item) => item.key === group.field) ?? { label: group.field, precision: null, unit: "" };
  const data = history.map((item) => (typeof item[group.field] === "number" ? item[group.field] : null));
  return { labels, metric, data };
}

function chartBounds(data) {
  const numeric = data.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (!numeric.length) return null;
  const min = Math.min(...numeric);
  const max = Math.max(...numeric);
  const span = max - min;
  const pad = span === 0 ? Math.max(1, Math.abs(max) * 0.05) : span * 0.08;
  return { min: min - pad, max: max + pad };
}

function renderCharts() {
  const history = historyCache;
  if (!chartGrid.children.length || chartGrid.children.length !== schema.charts.length) {
    chartInstances.forEach((chart) => chart.destroy());
    chartInstances.clear();
    chartGrid.innerHTML = "";
    schema.charts.forEach((group) => chartGrid.appendChild(makeChartCard(group)));
  }

  schema.charts.forEach((group) => {
    const canvas = document.getElementById(group.id);
    if (!canvas || !window.Chart) return;

    const { labels, metric, data } = seriesFor(group, history);
    const existing = chartInstances.get(group.id);
    const bounds = chartBounds(data);

    if (!existing) {
      const chart = new Chart(canvas, {
        type: "line",
        data: {
          labels,
          datasets: [
            {
              label: metric.label,
              data,
              borderColor: chartPalette[group.field] ?? "#0d6efd",
              backgroundColor: withAlpha(chartPalette[group.field] ?? "#0d6efd", 0.12),
              borderWidth: 2,
              pointRadius: 0,
              pointHoverRadius: 3,
              tension: 0.32,
              fill: true,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: {
            duration: 180,
          },
          interaction: { mode: "index", intersect: false },
          plugins: {
            legend: {
              display: false,
            },
          },
          scales: {
            y: {
              beginAtZero: false,
              suggestedMin: bounds?.min,
              suggestedMax: bounds?.max,
              grid: { color: "rgba(148, 163, 184, 0.18)" },
              ticks: { maxTicksLimit: 6 },
            },
            x: {
              grid: { display: false },
              ticks: { maxTicksLimit: 8 },
            },
          },
        },
      });
      chartInstances.set(group.id, chart);
      return;
    }

    existing.data.labels = labels;
    existing.data.datasets[0].data = data;
    existing.data.datasets[0].label = metric.label;
    existing.data.datasets[0].backgroundColor = withAlpha(chartPalette[group.field] ?? "#0d6efd", 0.12);
    existing.options.scales.y.suggestedMin = bounds?.min;
    existing.options.scales.y.suggestedMax = bounds?.max;
    existing.update("none");
  });
  historyMeta.textContent = `${history.length} points · ${activeHistoryRange === "all" ? "7d" : activeHistoryRange}`;
}

async function loadHistoryForRange(range) {
  const hours = rangeHours(range);
  const payload = await fetchJson(`/api/history?hours=${encodeURIComponent(hours)}`);
  historyCache = Array.isArray(payload.items)
    ? payload.items.sort((a, b) => new Date(a.received_at).getTime() - new Date(b.received_at).getTime())
    : [];
  setActiveHistoryRange(range);
  pruneHistoryCache();
  renderCharts();
}

async function refresh() {
  const hours = rangeHours(activeHistoryRange);
  let payload = null;
  try {
    // Fetch the entire active history range to ensure zero gaps,
    // even if the browser tab was throttled or the network lagged.
    payload = await fetchJson(`/api/history?hours=${encodeURIComponent(hours)}`);
  } catch (error) {
    console.error("Refresh failed:", error);
    payload = { items: [] };
  }

  // Synchronize local cache with server state
  historyCache = Array.isArray(payload.items)
    ? payload.items.sort((a, b) => new Date(a.received_at).getTime() - new Date(b.received_at).getTime())
    : [];

  const latestSample = historyCache.length > 0 ? historyCache[historyCache.length - 1] : null;

  renderMetrics(latestSample);
  renderStatus(latestSample, historyCache.length, latestSample ? "Live" : "Initializing");
  renderPayload(latestSample);
  heroSubtitle.textContent = describeConditions(latestSample);
  renderCharts();
}

async function bootstrap() {
  try {
    schema = await schemaPromise;
    historyRangeButtons.forEach((button) => {
      button.addEventListener("click", () => {
        loadHistoryForRange(button.dataset.historyRange).catch(() => {
          historyMeta.textContent = "Unable to load";
        });
      });
    });
    await loadHistoryForRange(activeHistoryRange);
    await refresh();
    setInterval(refresh, 10_000);
  } catch (error) {
    historyMeta.textContent = "Unable to load";
    statusPanel.innerHTML = `<div class="text-danger">${error instanceof Error ? error.message : "Unexpected error"}</div>`;
  }
}

bootstrap();
