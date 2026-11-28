// Shared helpers for the Google Places Edge Functions.
//
// These functions own the server-side Google key and treat Supabase as the
// source of truth: Google is only called on a cache miss, and every result is
// persisted (cafes row + cached photo in Storage) so the next request is free.

import {
  createClient,
  SupabaseClient,
} from 'https://esm.sh/@supabase/supabase-js@2.81.1';

export const GOOGLE_PLACES_API_KEY = Deno.env.get('GOOGLE_PLACES_API_KEY');
export const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
export const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
export const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY');

export const PHOTO_BUCKET = 'cafe-photos';

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Web Mercator tile containing a coordinate. Used as the unit for the Google
// backfill rate limit: a zoom-13 tile is roughly 4 km square in NZ/Sydney.
export function tileKey(lat: number, lng: number, zoom = 13): string {
  const n = 2 ** zoom;
  const x = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return `z${zoom}:${x}:${y}`;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}

export function createServiceClient(): SupabaseClient {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Missing Supabase function environment');
  }
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
}

// Reject callers that are not signed-in users. The anon key ships in the app
// bundle, so without this check anyone on the internet could invoke these
// functions and burn the Google Places budget. The anon key alone is not a
// user token, so `getUser()` fails for it. Returns the user id, or null.
export async function requireUser(req: Request): Promise<string | null> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader || !SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data, error } = await client.auth.getUser();
  return !error && data?.user ? data.user.id : null;
}

// Minimal place shape the client consumes (matches convertPlaceToCafe input).
export interface PlaceLike {
  place_id: string;
  name: string | null;
  formatted_address: string | null;
  rating: number | null;
  types: string[] | null;
  geometry: { location: { lat: number | null; lng: number | null } };
  thumbnail_url: string | null;
}

// Detailed shape the client consumes (matches getPlaceDetails / enrich input).
export interface DetailsLike {
  place_id: string;
  name: string | null;
  formatted_address: string | null;
  formatted_phone_number: string | null;
  opening_hours: unknown | null;
  rating: number | null;
  types: string[] | null;
  geometry: { location: { lat: number | null; lng: number | null } };
  photos: string[];
  /** IANA zone the opening hours are in, e.g. 'Australia/Sydney'. */
  time_zone: string;
}

function coord(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Service regions (public.service_regions) are the hard scope: no result
// outside an enabled region is ever cached or returned, and Google is only
// asked about places inside one. Kept in the database so a region can be
// switched off without a deploy; cached per isolate for a few minutes.
export interface ServiceRegion {
  id: string;
  name: string;
  min_lat: number;
  max_lat: number;
  min_lng: number;
  max_lng: number;
  time_zone: string;
  google_region: string;
}

const REGION_CACHE_MS = 5 * 60 * 1000;
// Used only if the table can't be read, so an outage degrades to the
// original NZ-only behaviour rather than serving (and paying for) everywhere.
const FALLBACK_REGIONS: ServiceRegion[] = [
  {
    id: 'nz',
    name: 'New Zealand',
    min_lat: -47.5,
    max_lat: -33.8,
    min_lng: 166.0,
    max_lng: 179.5,
    time_zone: 'Pacific/Auckland',
    google_region: 'nz',
  },
];
let regionCache: { at: number; regions: ServiceRegion[] } | null = null;

export async function loadRegions(supabase: SupabaseClient): Promise<ServiceRegion[]> {
  if (regionCache && Date.now() - regionCache.at < REGION_CACHE_MS) return regionCache.regions;
  const { data, error } = await supabase
    .from('service_regions')
    .select('id, name, min_lat, max_lat, min_lng, max_lng, time_zone, google_region')
    .eq('enabled', true);
  if (error || !Array.isArray(data) || data.length === 0) {
    if (error) console.warn('service_regions lookup failed:', error.message);
    return regionCache?.regions ?? FALLBACK_REGIONS;
  }
  regionCache = { at: Date.now(), regions: data as ServiceRegion[] };
  return regionCache.regions;
}

/** The enabled region containing a coordinate, or null. Smallest box wins. */
export function regionForCoords(
  lat: number | null,
  lng: number | null,
  regions: ServiceRegion[]
): ServiceRegion | null {
  if (lat === null || lng === null) return null;
  let best: ServiceRegion | null = null;
  let bestArea = Infinity;
  for (const r of regions) {
    if (lat >= r.min_lat && lat <= r.max_lat && lng >= r.min_lng && lng <= r.max_lng) {
      const area = (r.max_lat - r.min_lat) * (r.max_lng - r.min_lng);
      if (area < bestArea) {
        best = r;
        bestArea = area;
      }
    }
  }
  return best;
}

// True when a place lies inside an enabled service region. Places without
// coordinates are dropped: an address alone can't say which side of a
// region boundary they are on.
export function isServedPlace(
  place: {
    geometry?: { location?: { lat?: number | null; lng?: number | null } } | null;
    latitude?: number | null;
    longitude?: number | null;
  },
  regions: ServiceRegion[]
): boolean {
  const lat = coord(place?.geometry?.location?.lat ?? place?.latitude);
  const lng = coord(place?.geometry?.location?.lng ?? place?.longitude);
  return regionForCoords(lat, lng, regions) !== null;
}

// Download a single Google Place Photo once and store it in Supabase Storage,
// returning a permanent public URL. Reuses an already-cached photo if present
// so Google is billed at most once per (place_id, position).
export async function cachePhoto(
  supabase: SupabaseClient,
  placeId: string,
  photoReference: string | undefined | null,
  position: number,
  maxWidth = 800
): Promise<string | null> {
  if (!placeId || !photoReference) return null;

  const { data: existing } = await supabase
    .from('cafe_photos')
    .select('public_url')
    .eq('place_id', placeId)
    .eq('position', position)
    .maybeSingle();

  if (existing?.public_url) return existing.public_url;

  if (!GOOGLE_PLACES_API_KEY) return null;

  try {
    const url =
      `https://maps.googleapis.com/maps/api/place/photo?maxwidth=${maxWidth}` +
      `&photo_reference=${photoReference}&key=${GOOGLE_PLACES_API_KEY}`;
    const res = await fetch(url);
    if (!res.ok) return null;

    const contentType = res.headers.get('content-type') || 'image/jpeg';
    const ext = contentType.includes('png') ? 'png' : 'jpg';
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) return null;

    const storagePath = `${placeId}/${position}.${ext}`;
    const { error: uploadError } = await supabase.storage
      .from(PHOTO_BUCKET)
      .upload(storagePath, bytes, { contentType, upsert: true });

    if (uploadError) {
      console.warn('Photo upload failed:', uploadError.message);
      return null;
    }

    const { data: pub } = supabase.storage.from(PHOTO_BUCKET).getPublicUrl(storagePath);
    const publicUrl = pub?.publicUrl ?? null;
    if (!publicUrl) return null;

    const { error: insertError } = await supabase.from('cafe_photos').upsert(
      {
        place_id: placeId,
        photo_reference: photoReference,
        storage_path: storagePath,
        public_url: publicUrl,
        width: maxWidth,
        position,
      },
      { onConflict: 'place_id,position' }
    );
    if (insertError) {
      console.warn('cafe_photos upsert failed:', insertError.message);
    }

    return publicUrl;
  } catch (error) {
    console.warn(
      'cachePhoto error:',
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}

// Upsert a Google Places "basic" result (from Nearby/Text Search) into `cafes`
// and cache its thumbnail. Returns the thumbnail public URL (or null).
export async function upsertCafeFromPlace(
  supabase: SupabaseClient,
  place: Record<string, any>,
  cacheThumb = true
): Promise<string | null> {
  const placeId: string | undefined = place.place_id || place.id;
  if (!placeId) return null;

  const lat = coord(place?.geometry?.location?.lat);
  const lng = coord(place?.geometry?.location?.lng);

  let thumbnailUrl: string | null = null;
  if (cacheThumb && Array.isArray(place.photos) && place.photos[0]?.photo_reference) {
    thumbnailUrl = await cachePhoto(supabase, placeId, place.photos[0].photo_reference, 0, 800);
  }

  const row: Record<string, unknown> = {
    place_id: placeId,
    name: place.name ?? null,
    formatted_address: place.formatted_address || place.vicinity || null,
    rating: typeof place.rating === 'number' ? place.rating : null,
    latitude: lat,
    longitude: lng,
    types: Array.isArray(place.types) ? place.types : null,
    updated_at: new Date().toISOString(),
  };
  if (thumbnailUrl) row.thumbnail_url = thumbnailUrl;

  const { error } = await supabase.from('cafes').upsert(row, { onConflict: 'place_id' });
  if (error) {
    console.warn('cafes upsert failed:', error.message);
  } else {
    fetchMissingHours(supabase, [placeId]);
  }

  return thumbnailUrl;
}

// Run work after the response has been sent. Supabase Edge Runtime exposes
// EdgeRuntime.waitUntil; elsewhere (local `deno run`) the promise simply runs
// unawaited.
export function runInBackground(work: Promise<unknown>): void {
  const runtime = (globalThis as any).EdgeRuntime;
  const guarded = work.catch((error) =>
    console.warn('Background task failed:', error instanceof Error ? error.message : String(error))
  );
  if (runtime && typeof runtime.waitUntil === 'function') {
    runtime.waitUntil(guarded);
  }
}

// ---------------------------------------------------------------------------
// Opening hours
// ---------------------------------------------------------------------------

// Most cafes fetched for hours in one background pass, so a single cold-area
// request can't fan out into an unbounded Google bill.
const MAX_HOURS_PER_PASS = 40;
const HOURS_CONCURRENCY = 5;

export interface HoursFetchResult {
  /**
   * saved    hours stored
   * none     Google has no hours (or no such place); marked fetched, never retried
   * refused  Google refused the request (quota, billing, key); retry later
   * error    transient failure; retry later
   */
  result: 'saved' | 'none' | 'refused' | 'error';
  /** Google's status, e.g. OK, OVER_QUERY_LIMIT, REQUEST_DENIED; or a local reason. */
  status: string;
  /** Google's error_message, when it sent one. */
  message?: string;
}

// Statuses that mean Google is refusing this key/project rather than this
// cafe. Every further request would fail the same way, so callers stop.
const REFUSED_STATUSES = new Set(['OVER_QUERY_LIMIT', 'REQUEST_DENIED', 'OVER_DAILY_LIMIT']);
// Statuses that are about this place_id and will never succeed: mark the cafe
// fetched (no hours) so it can't block later passes.
const PERMANENT_STATUSES = new Set(['NOT_FOUND', 'INVALID_REQUEST', 'ZERO_RESULTS']);

// Ask Google Place Details for opening_hours only (no photos, no other
// fields) and store it with hours_fetched_at. A cafe Google lists without
// hours, or doesn't know, is still marked fetched, so it is never billed
// again; refused and transient failures leave it unmarked so a later pass
// retries.
export async function fetchHoursOnly(
  supabase: SupabaseClient,
  placeId: string
): Promise<HoursFetchResult> {
  if (!placeId) return { result: 'error', status: 'NO_PLACE_ID' };
  if (!GOOGLE_PLACES_API_KEY) return { result: 'refused', status: 'NO_API_KEY' };
  try {
    const res = await fetch(
      `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(placeId)}` +
        `&fields=opening_hours&key=${GOOGLE_PLACES_API_KEY}`
    );
    const data = await res.json().catch(() => ({ status: `HTTP_${res.status}` }));
    const status: string = typeof data?.status === 'string' ? data.status : `HTTP_${res.status}`;
    const message: string | undefined = data?.error_message || undefined;

    if (REFUSED_STATUSES.has(status)) {
      console.warn(`Hours fetch refused (${status}): ${message ?? ''}`);
      return { result: 'refused', status, message };
    }
    if (status !== 'OK' && !PERMANENT_STATUSES.has(status)) {
      console.warn(`Hours fetch for ${placeId} failed: ${status} ${message ?? ''}`);
      return { result: 'error', status, message };
    }

    const hours = status === 'OK' ? data.result?.opening_hours ?? null : null;
    const { error } = await supabase
      .from('cafes')
      .update({
        // Keep periods (what open-now is computed from) and the display text;
        // drop Google's open_now snapshot, which is stale as soon as stored.
        opening_hours: hours
          ? { periods: hours.periods ?? [], weekday_text: hours.weekday_text ?? [] }
          : null,
        hours_fetched_at: new Date().toISOString(),
      })
      .eq('place_id', placeId);
    if (error) {
      console.warn(`Hours save for ${placeId} failed:`, error.message);
      return { result: 'error', status: 'DB_WRITE_FAILED', message: error.message };
    }
    return { result: hours ? 'saved' : 'none', status, message };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Hours fetch for ${placeId} errored:`, message);
    return { result: 'error', status: 'FETCH_FAILED', message };
  }
}

// Fetch hours, in the background, for whichever of these cafes have never
// had them fetched. Cafes already fetched cost nothing.
export function fetchMissingHours(supabase: SupabaseClient, placeIds: string[]): void {
  const ids = Array.from(new Set(placeIds.filter(Boolean)));
  if (ids.length === 0) return;

  runInBackground(
    (async () => {
      const { data, error } = await supabase
        .from('cafes')
        .select('place_id')
        .in('place_id', ids)
        .is('hours_fetched_at', null)
        .limit(MAX_HOURS_PER_PASS);
      if (error) {
        console.warn('Missing-hours lookup failed:', error.message);
        return;
      }
      const queue = (data ?? []).map((row: { place_id: string }) => row.place_id);
      const worker = async () => {
        for (let id = queue.shift(); id; id = queue.shift()) {
          const { result } = await fetchHoursOnly(supabase, id);
          // Google is refusing the key: stop rather than burn more requests.
          if (result === 'refused') queue.length = 0;
        }
      };
      await Promise.all(Array.from({ length: HOURS_CONCURRENCY }, worker));
    })()
  );
}

// Upsert many Google "basic" results into `cafes` in one statement, then cache
// thumbnails for the first `thumbnailCount` in the background so the caller is
// never kept waiting on photo downloads. Rows that already have a thumbnail
// keep it: the row written here omits thumbnail_url, and cachePhoto reuses a
// stored photo instead of fetching a new one.
export async function upsertCafesFromPlaces(
  supabase: SupabaseClient,
  places: Record<string, any>[],
  thumbnailCount: number
): Promise<void> {
  const rows = places
    .filter((place) => place.place_id || place.id)
    .map((place) => ({
      place_id: place.place_id || place.id,
      name: place.name ?? null,
      formatted_address: place.formatted_address || place.vicinity || null,
      rating: typeof place.rating === 'number' ? place.rating : null,
      latitude: coord(place?.geometry?.location?.lat),
      longitude: coord(place?.geometry?.location?.lng),
      types: Array.isArray(place.types) ? place.types : null,
      updated_at: new Date().toISOString(),
    }));
  if (rows.length === 0) return;

  const { error } = await supabase.from('cafes').upsert(rows, { onConflict: 'place_id' });
  if (error) {
    console.warn('cafes batch upsert failed:', error.message);
    return;
  }

  // Newly found cafes get their opening hours once, so Open Now covers them.
  fetchMissingHours(
    supabase,
    rows.map((row) => row.place_id)
  );

  const withPhotos = places
    .slice(0, thumbnailCount)
    .filter((place) => Array.isArray(place.photos) && place.photos[0]?.photo_reference);
  if (withPhotos.length === 0) return;

  runInBackground(
    Promise.all(
      withPhotos.map(async (place) => {
        const placeId = place.place_id || place.id;
        const url = await cachePhoto(supabase, placeId, place.photos[0].photo_reference, 0, 800);
        if (!url) return;
        const { error: thumbError } = await supabase
          .from('cafes')
          .update({ thumbnail_url: url })
          .eq('place_id', placeId)
          .is('thumbnail_url', null);
        if (thumbError) console.warn('thumbnail update failed:', thumbError.message);
      })
    )
  );
}

// Build the client-facing place shape from a Google result + cached thumbnail.
export function googlePlaceToPlaceLike(
  place: Record<string, any>,
  thumbnailUrl: string | null
): PlaceLike {
  return {
    place_id: place.place_id || place.id,
    name: place.name ?? null,
    formatted_address: place.formatted_address || place.vicinity || null,
    rating: typeof place.rating === 'number' ? place.rating : null,
    types: Array.isArray(place.types) ? place.types : null,
    geometry: {
      location: {
        lat: coord(place?.geometry?.location?.lat),
        lng: coord(place?.geometry?.location?.lng),
      },
    },
    thumbnail_url: thumbnailUrl,
  };
}

// Build the client-facing place shape from a stored cafes row.
export function cafeRowToPlaceLike(row: Record<string, any>): PlaceLike {
  return {
    place_id: row.place_id,
    name: row.name ?? null,
    formatted_address: row.formatted_address ?? null,
    rating: typeof row.rating === 'number' ? row.rating : row.rating ?? null,
    types: Array.isArray(row.types) ? row.types : null,
    geometry: {
      location: {
        lat: coord(row.latitude),
        lng: coord(row.longitude),
      },
    },
    thumbnail_url: row.thumbnail_url ?? null,
  };
}
