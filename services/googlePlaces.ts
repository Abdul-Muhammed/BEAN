import { CafeHours } from '../data/mockData';
import { supabase } from '../lib/supabase';
import { isOpenNow, todayHoursLabel } from '../lib/openingHours';

// All Google Places access now goes through Supabase Edge Functions, which own
// the server-side Google key and treat the Postgres `cafes` table + Storage as
// the source of truth. The client never calls Google directly, so there is no
// Places API key in the app bundle and photos are served from our own bucket.

export const DEFAULT_CAFE_IMAGE =
  'https://images.pexels.com/photos/302899/pexels-photo-302899.jpeg?auto=compress&cs=tinysrgb&w=800';

export interface PlacePhoto {
  photo_reference: string;
  height: number;
  width: number;
}

// Shape returned by the search/nearby Edge Functions (matches `PlaceLike` in
// the function `_shared/places.ts`).
export interface PlaceDetails {
  place_id: string;
  name: string | null;
  formatted_address?: string | null;
  rating?: number | null;
  types?: string[] | null;
  geometry?: { location: { lat: number | null; lng: number | null } };
  thumbnail_url?: string | null;
}

// Country-level boxes for the places the app can ever serve (New Zealand,
// Australia). The server's service_regions table decides which areas are
// actually live (e.g. Greater Sydney) and can switch them off without a
// release, so this is only a coarse safety net against stale caches.
const SERVED_COUNTRY_BOUNDS = [
  { minLat: -47.5, maxLat: -33.8, minLng: 166.0, maxLng: 179.5 }, // NZ
  { minLat: -44.0, maxLat: -10.0, minLng: 112.0, maxLng: 154.0 }, // AU
];

function looksLikeServedAddress(address?: string | null): boolean {
  if (!address) return false;
  return /new zealand|,\s*nz\b|\bnz$|australia|\bnsw\b/i.test(address.trim());
}

function servedCoordinates(lat: unknown, lng: unknown): boolean | null {
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  return SERVED_COUNTRY_BOUNDS.some(
    (b) => lat >= b.minLat && lat <= b.maxLat && lng >= b.minLng && lng <= b.maxLng
  );
}

// Client-side safety net: never render places outside the served countries,
// even if a deployed Edge Function or an old cache returns stale overseas data.
export function isServedPlace(place: any): boolean {
  const lat = place?.geometry?.location?.lat ?? place?.latitude;
  const lng = place?.geometry?.location?.lng ?? place?.longitude;
  const inBounds = servedCoordinates(lat, lng);
  if (inBounds !== null) return inBounds;

  return looksLikeServedAddress(
    place?.formatted_address ?? place?.vicinity ?? place?.location ?? null
  );
}

export function isServedCafe(cafe: any): boolean {
  return isServedPlace(cafe);
}

// Search cafes around an explicit coordinate through the Supabase Edge
// Function. The function reads the shared DB/cache first and only calls Google
// on a miss. `maxPages` is capped server-side to limit Google Places spend.
export async function searchCafesNearbyByCoords(
  lat: number,
  lng: number,
  radius: number = 5000,
  maxPages: number = 1
): Promise<PlaceDetails[]> {
  try {
    const { data, error } = await supabase.functions.invoke('nearby-cafes', {
      body: { lat, lng, radius, maxPages },
    });
    if (error) {
      console.warn('Nearby cafes function error:', error.message);
      return [];
    }
    return Array.isArray(data?.results) ? data.results.filter(isServedPlace) : [];
  } catch (error) {
    console.error('Error invoking nearby cafes function:', error);
    return [];
  }
}


// Search for cafes by text query through the Edge Function (DB-first, Google on
// miss). `near` (map centre or GPS) picks the region and biases Google toward
// it, so the same name resolves to the Sydney cafe in Sydney.
export async function searchCafesByText(
  query: string,
  near?: { latitude: number; longitude: number } | null
): Promise<PlaceDetails[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  try {
    const { data, error } = await supabase.functions.invoke('search-cafes', {
      body: near
        ? { query: trimmed, lat: near.latitude, lng: near.longitude }
        : { query: trimmed },
    });
    if (error) {
      console.warn('Search cafes function error:', error.message);
      return [];
    }
    return Array.isArray(data?.results) ? data.results.filter(isServedPlace) : [];
  } catch (error) {
    console.error('Error searching cafes by text:', error);
    return [];
  }
}

// Get detailed place information through the Edge Function. Returns cached DB
// details when available; Google Place Details is only called on a miss/stale
// entry. Photos come back as Supabase Storage URLs (already cached).
export async function getPlaceDetails(placeId: string): Promise<any | null> {
  if (!placeId) return null;
  try {
    const { data, error } = await supabase.functions.invoke('cafe-details', {
      body: { placeId },
    });
    if (error) {
      console.warn('Cafe details function error:', error.message);
      return null;
    }
    return data?.result ?? null;
  } catch (error) {
    console.error('Error fetching place details:', error);
    return null;
  }
}

// Parse opening hours from a Google Places opening_hours object. Open/closed is
// worked out in the cafe's own time zone and handles split days, overnight
// hours and 24/7 cafes (see lib/openingHours.ts, which mirrors
// public.cafe_open_now).
export function parseOpeningHours(openingHours: any, timeZone?: string | null): CafeHours | null {
  const periods = openingHours?.periods;
  const openNow = isOpenNow(periods, new Date(), timeZone);
  if (openNow === null) return null;

  const today = todayHoursLabel(periods, new Date(), timeZone);
  return {
    openNow,
    currentHours: `${openNow ? 'Open Now' : 'Closed'}${today ? ` ${today}` : ''}`,
    weeklyHours: periods,
  };
}

// Determine amenities from Google Places types

// Convert a search/nearby result to our Cafe format. Photos are already cached
// Storage URLs (no Google photo call here); falls back to a placeholder image.
export function convertPlaceToCafe(place: any): any {
  const photoUrl = place?.thumbnail_url || DEFAULT_CAFE_IMAGE;

  const geoLat = place?.geometry?.location?.lat;
  const geoLng = place?.geometry?.location?.lng;
  const latitude = typeof geoLat === 'number' ? geoLat : undefined;
  const longitude = typeof geoLng === 'number' ? geoLng : undefined;

  // Details (phone, hours, extra photos) are lazy loaded when the user opens
  // the cafe via enrichCafeWithDetails.
  return {
    id: place.place_id || place.id,
    name: place.name,
    location: place.formatted_address || place.vicinity || 'Unknown location',
    // Unrated cafes stay at 0 so they never count as Top Rated.
    rating: typeof place.rating === 'number' ? place.rating : 0,
    image: photoUrl,
    description: `A popular cafe located at ${place.formatted_address || place.vicinity || 'this area'}. ${place.rating ? `Rated ${place.rating} stars by Google users.` : ''}`,
    reviews: [],
    place_id: place.place_id || place.id,
    phone: undefined,
    hours: undefined,
    favoritesCount: 0,
    savedCount: 0,
    photos: [photoUrl],
    latitude,
    longitude,
  };
}

// Enrich cafe with detailed information (lazy loaded - only called when user
// views a cafe). Photos returned here are already cached Storage URLs.
export async function enrichCafeWithDetails(placeId: string): Promise<any | null> {
  if (!placeId) {
    return null;
  }

  const placeDetails = await getPlaceDetails(placeId);
  if (!placeDetails) {
    return null;
  }
  if (!isServedPlace(placeDetails)) {
    return null;
  }

  // Photos come back from the Edge Function as ready-to-use Storage URLs.
  const photos: string[] = Array.isArray(placeDetails.photos)
    ? placeDetails.photos.filter(Boolean)
    : [];

  const hours = placeDetails.opening_hours
    ? parseOpeningHours(placeDetails.opening_hours, placeDetails.time_zone)
    : null;

  const geoLat = placeDetails?.geometry?.location?.lat;
  const geoLng = placeDetails?.geometry?.location?.lng;
  const latitude = typeof geoLat === 'number' ? geoLat : undefined;
  const longitude = typeof geoLng === 'number' ? geoLng : undefined;

  return {
    name: placeDetails.name || undefined,
    location: placeDetails.formatted_address || undefined,
    description: `A popular cafe located at ${placeDetails.formatted_address || 'this area'}. ${
      placeDetails.rating ? `Rated ${placeDetails.rating} stars by Google users.` : ''
    }`,
    image: photos[0] || undefined,
    phone: placeDetails.formatted_phone_number || undefined,
    hours: hours || undefined,
    photos: photos.length > 0 ? photos : undefined,
    rating: placeDetails.rating || undefined,
    latitude,
    longitude,
  };
}
