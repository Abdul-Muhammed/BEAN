#!/usr/bin/env node
// One-off seed of a service region's cafes from Google Nearby Search.
//
// Fills public.cafes for a region (e.g. Greater Sydney) before it is switched
// on, so the first users see a full map, and records every tile it covers in
// places_backfill_log so the nearby-cafes function won't pay for it again.
//
// Budget-aware:
//   --dry-run         count tiles / Google requests and estimate cost; no calls.
//   --max-calls N     hard stop after N Google requests (default 200). Run it
//                     again on later days to continue: finished tiles are
//                     skipped, so the seed is resumable.
//   --pages 1|2       Nearby pages per point (20 results each; default 2).
//   --subdivide N     split dense tiles into N x N points (default 2).
// Thumbnails and opening hours are NOT fetched here (they are lazy / the
// backfill-cafe-hours function), so photo and Details spend stays flat.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GOOGLE_PLACES_API_KEY.
// Usage: node scripts/seed-region.mjs --region syd --dry-run

import { createClient } from '@supabase/supabase-js';

const ZOOM = 13; // must match tileKey() in supabase/functions/_shared/places.ts
const BACKFILL_TTL_DAYS = 30; // must match nearby-cafes
// Google legacy Nearby Search list price per request (USD), before the
// monthly free usage. Only used for the dry-run estimate.
const EST_USD_PER_REQUEST = 0.032;
// Inner suburbs with far more than 40 cafes per tile; these get subdivided.
const DENSE_BOXES = {
  syd: { minLat: -33.95, maxLat: -33.78, minLng: 151.1, maxLng: 151.3 },
};

function parseArgs(argv) {
  const args = { region: null, dryRun: false, maxCalls: 200, pages: 2, subdivide: 2 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--region') args.region = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--max-calls') args.maxCalls = Number(argv[++i]);
    else if (a === '--pages') args.pages = Number(argv[++i]);
    else if (a === '--subdivide') args.subdivide = Number(argv[++i]);
    else throw new Error(`Unknown argument ${a}`);
  }
  if (!args.region) throw new Error('--region is required (e.g. --region syd)');
  if (!(args.pages === 1 || args.pages === 2)) throw new Error('--pages must be 1 or 2');
  if (!(args.maxCalls > 0)) throw new Error('--max-calls must be positive');
  if (!(args.subdivide >= 1 && args.subdivide <= 4)) throw new Error('--subdivide must be 1-4');
  return args;
}

// Web Mercator tile maths (same as tileKey on the server).
const lngToX = (lng) => Math.floor(((lng + 180) / 360) * 2 ** ZOOM);
const latToY = (lat) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** ZOOM);
};
const xToLng = (x) => (x / 2 ** ZOOM) * 360 - 180;
const yToLat = (y) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** ZOOM;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

function metersBetween(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const meanLat = (((lat1 + lat2) / 2) * Math.PI) / 180;
  const x = (((lng2 - lng1) * Math.PI) / 180) * Math.cos(meanLat);
  const y = ((lat2 - lat1) * Math.PI) / 180;
  return R * Math.sqrt(x * x + y * y);
}

// Every z13 tile overlapping the region, each with the search points that
// cover it: one centre point, or N x N for tiles in the dense box.
function planTiles(region, dense, subdivide) {
  const tiles = [];
  for (let x = lngToX(region.min_lng); x <= lngToX(region.max_lng); x++) {
    for (let y = latToY(region.max_lat); y <= latToY(region.min_lat); y++) {
      const west = xToLng(x);
      const east = xToLng(x + 1);
      const north = yToLat(y);
      const south = yToLat(y + 1);
      const isDense =
        dense &&
        south < dense.maxLat && north > dense.minLat && west < dense.maxLng && east > dense.minLng;
      const n = isDense ? subdivide : 1;
      const points = [];
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const lat = north + ((south - north) * (i + 0.5)) / n;
          const lng = west + ((east - west) * (j + 0.5)) / n;
          // Radius reaching the corners of this sub-cell.
          const radius = Math.ceil(
            metersBetween(lat, lng, north + ((south - north) * i) / n, west + ((east - west) * j) / n)
          );
          points.push({ lat, lng, radius });
        }
      }
      const centreLat = (north + south) / 2;
      const centreLng = (west + east) / 2;
      tiles.push({ key: `z${ZOOM}:${x}:${y}`, centreLat, centreLng, points });
    }
  }
  return tiles;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function nearby(apiKey, point, pages, budget) {
  const results = [];
  let token;
  for (let page = 0; page < pages; page++) {
    if (budget.used >= budget.max) break;
    const url = token
      ? `https://maps.googleapis.com/maps/api/place/nearbysearch/json?pagetoken=${token}&key=${apiKey}`
      : `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${point.lat},${point.lng}` +
        `&radius=${point.radius}&type=cafe&key=${apiKey}`;
    if (token) await sleep(2000); // next_page_token needs a moment to activate
    budget.used++;
    const data = await (await fetch(url)).json();
    if (['OVER_QUERY_LIMIT', 'REQUEST_DENIED', 'OVER_DAILY_LIMIT'].includes(data.status)) {
      throw new Error(`Google refused: ${data.status} ${data.error_message ?? ''}`);
    }
    if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
      console.warn(`  Nearby ${data.status} at ${point.lat.toFixed(4)},${point.lng.toFixed(4)}`);
      break;
    }
    results.push(...(data.results ?? []));
    token = data.next_page_token;
    if (!token) break;
  }
  return results;
}

function toRow(place) {
  const lat = place?.geometry?.location?.lat;
  const lng = place?.geometry?.location?.lng;
  return {
    place_id: place.place_id,
    name: place.name ?? null,
    formatted_address: place.formatted_address || place.vicinity || null,
    rating: typeof place.rating === 'number' ? place.rating : null,
    latitude: typeof lat === 'number' ? lat : null,
    longitude: typeof lng === 'number' ? lng : null,
    types: Array.isArray(place.types) ? place.types : null,
    updated_at: new Date().toISOString(),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GOOGLE_PLACES_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  }
  if (!args.dryRun && !GOOGLE_PLACES_API_KEY) throw new Error('Set GOOGLE_PLACES_API_KEY');

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const { data: region, error: regionError } = await supabase
    .from('service_regions')
    .select('*')
    .eq('id', args.region)
    .maybeSingle();
  if (regionError) throw new Error(`service_regions: ${regionError.message}`);
  if (!region) throw new Error(`No service region "${args.region}"`);

  const dense = DENSE_BOXES[region.id] ?? null;
  const all = planTiles(region, dense, args.subdivide);

  // Resumable: skip tiles filled within the backfill window.
  const cutoff = new Date(Date.now() - BACKFILL_TTL_DAYS * 86400000).toISOString();
  const { data: done, error: logError } = await supabase
    .from('places_backfill_log')
    .select('tile_key')
    .in('tile_key', all.map((t) => t.key))
    .gt('last_run', cutoff);
  if (logError) throw new Error(`places_backfill_log: ${logError.message}`);
  const doneKeys = new Set((done ?? []).map((r) => r.tile_key));

  // Densest first: nearest the dense box centre (else region centre).
  const fLat = dense ? (dense.minLat + dense.maxLat) / 2 : (region.min_lat + region.max_lat) / 2;
  const fLng = dense ? (dense.minLng + dense.maxLng) / 2 : (region.min_lng + region.max_lng) / 2;
  const todo = all
    .filter((t) => !doneKeys.has(t.key))
    .sort(
      (a, b) =>
        metersBetween(fLat, fLng, a.centreLat, a.centreLng) -
        metersBetween(fLat, fLng, b.centreLat, b.centreLng)
    );

  const points = todo.reduce((n, t) => n + t.points.length, 0);
  const worstCalls = points * args.pages;
  console.log(`Region ${region.name} (${region.id}), enabled=${region.enabled}`);
  console.log(`Tiles: ${all.length} total, ${doneKeys.size} already filled, ${todo.length} to do`);
  console.log(`Search points: ${points}; Google requests: ${points}-${worstCalls}`);
  console.log(
    `Est. list price: US$${(points * EST_USD_PER_REQUEST).toFixed(2)}-` +
      `${(worstCalls * EST_USD_PER_REQUEST).toFixed(2)} (before Google's monthly free usage)`
  );
  console.log(`This run stops after ${args.maxCalls} requests.`);
  if (args.dryRun) return;

  const budget = { used: 0, max: args.maxCalls };
  let tilesDone = 0;
  let cafes = 0;
  for (const tile of todo) {
    if (budget.used >= budget.max) break;
    const found = new Map();
    let complete = true;
    for (const point of tile.points) {
      if (budget.used >= budget.max) {
        complete = false;
        break;
      }
      for (const place of await nearby(GOOGLE_PLACES_API_KEY, point, args.pages, budget)) {
        const lat = place?.geometry?.location?.lat;
        const lng = place?.geometry?.location?.lng;
        if (
          place.place_id &&
          lat >= region.min_lat && lat <= region.max_lat &&
          lng >= region.min_lng && lng <= region.max_lng
        ) {
          found.set(place.place_id, place);
        }
      }
    }

    const rows = Array.from(found.values()).map(toRow);
    if (rows.length > 0) {
      const { error } = await supabase.from('cafes').upsert(rows, { onConflict: 'place_id' });
      if (error) throw new Error(`cafes upsert: ${error.message}`);
    }
    // Only a fully searched tile is marked done, so a budget stop mid-tile
    // gets finished next run.
    if (complete) {
      const { error } = await supabase.from('places_backfill_log').upsert({
        tile_key: tile.key,
        last_run: new Date().toISOString(),
        result_count: rows.length,
      });
      if (error) throw new Error(`places_backfill_log upsert: ${error.message}`);
      tilesDone++;
    }
    cafes += rows.length;
    console.log(`${tile.key}: ${rows.length} cafes (${budget.used}/${budget.max} requests)`);
  }

  console.log(
    `Done: ${tilesDone} tiles, ${cafes} cafes upserted, ${budget.used} Google requests. ` +
      `${todo.length - tilesDone} tiles left.`
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
