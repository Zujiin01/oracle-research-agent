// src/data/fredClient.js
// AXE 2 QUANTIQUE — Macro context : reactions aux non-evenements.
//
// Wrapper FRED (Federal Reserve Economic Data) gratuit. Deux modes :
//   1. Si FRED_API_KEY est defini dans .env -> utilise l'API JSON officielle
//   2. Sinon -> fallback sur l'endpoint CSV public (sans cle, illimite, gratuit)
//
// Series suivies (mensuelles) :
//   - CPIAUCSL : CPI All Urban Consumers (inflation headline)
//   - FEDFUNDS : Federal Funds Effective Rate
//   - UNRATE   : Unemployment Rate
//
// Cache local : data/fred_cache.json (TTL 24h, suffisant car series mensuelles).

'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const CACHE_PATH = path.join(__dirname, '..', '..', 'data', 'fred_cache.json');
const CACHE_TTL_MS = 24 * 3600 * 1000;

const SERIES = ['CPIAUCSL', 'FEDFUNDS', 'UNRATE'];

function readCache() {
  try {
    if (!fs.existsSync(CACHE_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    if (!raw || !raw.fetched_at) return null;
    if (Date.now() - raw.fetched_at > CACHE_TTL_MS) return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function writeCache(payload) {
  try {
    fs.writeFileSync(CACHE_PATH, JSON.stringify(payload, null, 2));
  } catch (e) {
    // non-fatal
  }
}

// Parse FRED CSV : header "observation_date,SERIES_ID" puis lignes "YYYY-MM-DD,value"
function parseCsv(csv, seriesId) {
  const lines = csv.trim().split('\n');
  if (lines.length < 2) return [];
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const [date, val] = lines[i].split(',');
    if (!date || val == null || val === '.' || val === '') continue;
    const num = parseFloat(val);
    if (!Number.isFinite(num)) continue;
    out.push({ date, value: num });
  }
  return out;
}

async function fetchSeriesCsv(seriesId) {
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}`;
  const r = await axios.get(url, { timeout: 15000, responseType: 'text' });
  return parseCsv(r.data, seriesId);
}

async function fetchSeriesApi(seriesId, apiKey) {
  const url = 'https://api.stlouisfed.org/fred/series/observations';
  const r = await axios.get(url, {
    params: {
      series_id: seriesId,
      api_key: apiKey,
      file_type: 'json',
      sort_order: 'asc'
    },
    timeout: 15000
  });
  const obs = r.data?.observations || [];
  return obs
    .map(o => ({ date: o.date, value: parseFloat(o.value) }))
    .filter(o => Number.isFinite(o.value));
}

// Calcule YoY pct change a partir du dernier point + meme mois -12
function computeYoY(points) {
  if (points.length < 13) return null;
  const last = points[points.length - 1];
  const prevYear = points[points.length - 13];
  if (!last || !prevYear || prevYear.value === 0) return null;
  return Math.round(((last.value - prevYear.value) / prevYear.value) * 10000) / 100;
}

// Calcule MoM pct change (dernier vs avant-dernier)
function computeMoM(points) {
  if (points.length < 2) return null;
  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  if (!last || !prev || prev.value === 0) return null;
  return Math.round(((last.value - prev.value) / prev.value) * 10000) / 100;
}

function summarize(seriesId, points) {
  if (!points || points.length === 0) return null;
  const last = points[points.length - 1];
  return {
    series_id: seriesId,
    latest_date: last.date,
    latest_value: last.value,
    mom_pct: computeMoM(points),
    yoy_pct: computeYoY(points),
    n_observations: points.length
  };
}

// Fetch toutes les series (cache 24h). Retourne { series: { CPIAUCSL: {...}, ... }, fetched_at, source }
async function getMacroSeries() {
  const cached = readCache();
  if (cached && cached.series) return cached;

  const apiKey = process.env.FRED_API_KEY;
  const source = apiKey ? 'fred_api' : 'fred_csv';
  const series = {};

  for (const id of SERIES) {
    try {
      const points = apiKey
        ? await fetchSeriesApi(id, apiKey)
        : await fetchSeriesCsv(id);
      series[id] = summarize(id, points);
    } catch (e) {
      series[id] = { series_id: id, error: e.message };
    }
  }

  const payload = {
    fetched_at: Date.now(),
    fetched_iso: new Date().toISOString(),
    source,
    series
  };
  writeCache(payload);
  return payload;
}

// Lecture synchrone du cache (sans refetch). Retourne null si pas de cache.
// Utilise par analyst.js pour injecter FRED dans le prompt sans bloquer.
function getMacroSeriesCached() {
  return readCache();
}

module.exports = {
  getMacroSeries,
  getMacroSeriesCached,
  SERIES
};
