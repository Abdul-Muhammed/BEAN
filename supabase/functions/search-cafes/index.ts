import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import {
  cafeRowToPlaceLike,
  corsHeaders,
  createServiceClient,
  GOOGLE_PLACES_API_KEY,
  googlePlaceToPlaceLike,
  isServedPlace,
  loadRegions,
  regionForCoords,
  ServiceRegion,
  jsonResponse,
  PlaceLike,
  requireUser,
  upsertCafesFromPlaces,
} from '../_shared/places.ts';

const CACHE_TTL_DAYS = 7;
const RESULT_LIMIT = 20;
// Any database match answers the query. A higher bar sent precise cafe names
// (which match one row) to Google on every search; the app now calls the
// search_cafes RPC first and only invokes this function when that found nothing.
const MIN_DB_RESULTS = 1;
// Cap how many fresh results we cache thumbnails for. Mirrors the map's
// `nearby-cafes` behavior so search results show real photos without an
// unbounded number of Google Photo calls per query.
const MAX_THUMBNAILS = 8;
// Google-backed searches one user may trigger per day (UTC). Text Search is
// the one Google call not bounded by area, so it is bounded per user instead.
const DAILY_GOOGLE_SEARCHES_PER_USER = 20;
// Shorter queries are answered from the database only: partial words are
// the bulk of distinct query strings and each would be a billed call.
const MIN_GOOGLE_QUERY_LENGTH = 3;
// Bias Google toward results around the searcher.
const LOCATION_BIAS_RADIUS_METERS = 30000;

interface SearchRequest {
  query: string;
  lat: number | null;
  lng: number | null;
}

function finiteOrNull(value: unknown, min: number, max: number): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return value !== null && value !== undefined && Number.isFinite(n) && n >= min && n <= max
    ? n
    : null;
}

function parseRequest(input: Partial<SearchRequest>): SearchRequest {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (query.length < 2) {
    throw new Error('query must be at least 2 characters');
  }
  const lat = finiteOrNull(input.lat, -90, 90);
  const lng = finiteOrNull(input.lng, -180, 180);
  return { query, lat: lng === null ? null : lat, lng: lat === null ? null : lng };
}

function normalizeKey(query: string): string {
  return query.toLowerCase().replace(/\s+/g, ' ').trim();
}

// Escape characters that have meaning inside a PostgREST `ilike` filter value.
function escapeLike(value: string): string {
  return value.replace(/[%,]/g, ' ').trim();
}

async function fetchGoogleTextSearch(
  query: string,
  region: ServiceRegion,
  bias: { lat: number; lng: number } | null
): Promise<Record<string, any>[]> {
  if (!GOOGLE_PLACES_API_KEY) {
    throw new Error('Missing GOOGLE_PLACES_API_KEY function secret');
  }
  const res = await fetch(
    `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(
      // Without the searcher's location, name the region instead (the old
      // "... New Zealand" behaviour).
      `${query} cafe coffee${bias ? '' : ` ${region.name}`}`
    )}&region=${region.google_region}` +
      (bias ? `&location=${bias.lat},${bias.lng}&radius=${LOCATION_BIAS_RADIUS_METERS}` : '') +
      `&key=${GOOGLE_PLACES_API_KEY}`
  );
  const data = await res.json();

  if (data.status === 'OVER_QUERY_LIMIT') {
    throw new Error('Google Places API quota exceeded');
  }
  if (data.status === 'REQUEST_DENIED') {
    throw new Error(
      `Google Places Text Search denied the request: ${data.error_message || 'no error_message'}`
    );
  }
  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    throw new Error(`Google Places API error: ${data.status} ${data.error_message || ''}`.trim());
  }
  return Array.isArray(data.results) ? data.results : [];
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }
  const userId = await requireUser(req);
  if (!userId) {
    return jsonResponse({ error: 'Unauthorized', results: [] }, 401);
  }

  try {
    const { query, lat, lng } = parseRequest(await req.json());
    const supabase = createServiceClient();
    const regions = await loadRegions(supabase);
    const served = (place: Record<string, any>) => isServedPlace(place, regions);

    // The searcher's region decides the Google bias and keys the cache, so
    // "single o" in Sydney and in Auckland are separate entries. No (or an
    // out-of-region) location searches the first region, i.e. NZ, as before.
    const searcherRegion = regionForCoords(lat, lng, regions);
    const region = searcherRegion ?? regions.find((r) => r.id === 'nz') ?? regions[0];
    const bias = searcherRegion && lat !== null && lng !== null ? { lat, lng } : null;
    const queryKey = `${region.id}:${normalizeKey(query)}`;

    // 1. Text-search cache: a previously-resolved query maps to place_ids.
    const { data: cacheRow } = await supabase
      .from('text_search_cache')
      .select('place_ids, expires_at')
      .eq('query_key', queryKey)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();

    if (cacheRow?.place_ids?.length) {
      const { data: rows } = await supabase
        .from('cafes')
        .select('*')
        .in('place_id', cacheRow.place_ids);
      const byId = new Map((rows ?? []).map((r: Record<string, any>) => [r.place_id, r]));
      const ordered: PlaceLike[] = (cacheRow.place_ids as string[])
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((row) => cafeRowToPlaceLike(row as Record<string, any>))
        .filter(served);
      if (ordered.length > 0) {
        return jsonResponse({ results: ordered, cache: 'hit' });
      }
    }

    // 2. DB trigram/ILIKE search over known cafes.
    const term = escapeLike(query);
    if (term.length >= 2) {
      const { data: dbRows, error: dbError } = await supabase
        .from('cafes')
        .select('*')
        .or(`name.ilike.%${term}%,formatted_address.ilike.%${term}%`)
        .limit(RESULT_LIMIT);
      if (dbError) {
        console.warn('cafes text search failed:', dbError.message);
      }
      const servedDbRows = Array.isArray(dbRows) ? dbRows.filter(served) : [];
      if (servedDbRows.length >= MIN_DB_RESULTS) {
        const results = servedDbRows.map((row: Record<string, any>) => cafeRowToPlaceLike(row));
        await writeSearchCache(supabase, queryKey, results.map((r) => r.place_id));
        return jsonResponse({ results, cache: 'db' });
      }
    }

    // 3. Cache miss: Google Text Search, persist, return. Guarded by a
    //    minimum length and a per-user daily cap; over either, the caller
    //    just gets the (empty) database answer.
    if (normalizeKey(query).length < MIN_GOOGLE_QUERY_LENGTH) {
      return jsonResponse({ results: [], cache: 'too_short' });
    }
    const { data: allowed, error: usageError } = await supabase.rpc('bump_google_usage', {
      p_user: userId,
      p_limit: DAILY_GOOGLE_SEARCHES_PER_USER,
    });
    if (usageError) {
      // Fail closed, like the nearby tile log.
      console.warn('bump_google_usage failed:', usageError.message);
      return jsonResponse({ results: [], cache: 'rate_limited' });
    }
    if (allowed !== true) {
      return jsonResponse({ results: [], cache: 'rate_limited' });
    }

    const googleResults = (await fetchGoogleTextSearch(query, region, bias)).filter(served);
    const topResults = googleResults.slice(0, RESULT_LIMIT);
    // One batched upsert. Thumbnails for the first few results download after
    // the response is sent; beyond the cap they are cached lazily by
    // `cafe-details` when a cafe is opened, bounding Google Photo spend.
    await upsertCafesFromPlaces(supabase, topResults, MAX_THUMBNAILS);
    const results: PlaceLike[] = topResults.map((place) => googlePlaceToPlaceLike(place, null));

    await writeSearchCache(supabase, queryKey, results.map((r) => r.place_id));
    return jsonResponse({ results, cache: 'miss' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected search error';
    console.error(message);
    return jsonResponse({ error: message, results: [] }, 400);
  }
});

async function writeSearchCache(
  supabase: ReturnType<typeof createServiceClient>,
  queryKey: string,
  placeIds: string[]
): Promise<void> {
  const expiresAt = new Date(Date.now() + CACHE_TTL_DAYS * 24 * 60 * 60 * 1000);
  const { error } = await supabase.from('text_search_cache').upsert({
    query_key: queryKey,
    place_ids: placeIds,
    expires_at: expiresAt.toISOString(),
  });
  if (error) {
    console.warn('text_search_cache upsert failed:', error.message);
  }
}
