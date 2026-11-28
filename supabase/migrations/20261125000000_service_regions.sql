-- Service regions (Sydney launch) + per-cafe time zone + Google usage caps.
--
--   service_regions   the allowlist of areas the edge functions serve and will
--                     spend Google calls on. Server-side config, so a region
--                     can be switched off (enabled = false) without an app
--                     release if costs spike. Sydney ships disabled.
--   cafes.time_zone   IANA zone each cafe's opening hours are in. Set by
--                     trigger from service_regions whenever coordinates are
--                     written, so every write path (edge functions, seed
--                     script) gets it for free.
--   cafe_open_now     gains a 3-argument form that takes the zone; the list
--                     RPCs pass c.time_zone. The 2-argument form stays
--                     (Pacific/Auckland) for compatibility.
--   google_usage      per-user daily count of Google-backed text searches,
--                     bumped atomically by bump_google_usage.

-- =====================================================
-- 1. service_regions
-- =====================================================
CREATE TABLE IF NOT EXISTS public.service_regions (
  id text PRIMARY KEY,
  name text NOT NULL,
  min_lat double precision NOT NULL,
  max_lat double precision NOT NULL,
  min_lng double precision NOT NULL,
  max_lng double precision NOT NULL,
  time_zone text NOT NULL,
  google_region text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (min_lat < max_lat AND min_lng < max_lng)
);

ALTER TABLE public.service_regions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can read enabled regions" ON public.service_regions;
CREATE POLICY "Anyone can read enabled regions"
  ON public.service_regions FOR SELECT USING (enabled);

-- NZ matches the old hardcoded NZ_BOUNDS. Sydney ships disabled: flip it on
-- once the Google console quotas are in place.
INSERT INTO public.service_regions
  (id, name, min_lat, max_lat, min_lng, max_lng, time_zone, google_region, enabled)
VALUES
  ('nz',  'New Zealand',    -47.5, -33.8, 166.0, 179.5, 'Pacific/Auckland', 'nz', true),
  ('syd', 'Greater Sydney', -34.20, -33.42, 150.50, 151.35, 'Australia/Sydney', 'au', false)
ON CONFLICT (id) DO NOTHING;

COMMENT ON TABLE public.service_regions IS
  'Areas the cafe edge functions serve and may spend Google calls on. enabled = false is the kill switch.';

-- =====================================================
-- 2. cafes.time_zone
-- =====================================================
ALTER TABLE public.cafes
  ADD COLUMN IF NOT EXISTS time_zone text NOT NULL DEFAULT 'Pacific/Auckland';

-- Zone of the region containing a point (enabled or not, so hours stay
-- correct while a region is switched off). Smallest box wins on overlap.
CREATE OR REPLACE FUNCTION public.region_time_zone(p_lat double precision, p_lng double precision)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT r.time_zone
  FROM public.service_regions r
  WHERE p_lat BETWEEN r.min_lat AND r.max_lat
    AND p_lng BETWEEN r.min_lng AND r.max_lng
  ORDER BY (r.max_lat - r.min_lat) * (r.max_lng - r.min_lng)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.cafes_set_time_zone()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF new.latitude IS NOT NULL AND new.longitude IS NOT NULL THEN
    new.time_zone := COALESCE(
      public.region_time_zone(new.latitude, new.longitude),
      new.time_zone,
      'Pacific/Auckland'
    );
  END IF;
  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS trg_cafes_set_time_zone ON public.cafes;
CREATE TRIGGER trg_cafes_set_time_zone
  BEFORE INSERT OR UPDATE OF latitude, longitude ON public.cafes
  FOR EACH ROW
  EXECUTE FUNCTION public.cafes_set_time_zone();

UPDATE public.cafes c
SET time_zone = z.tz
FROM (
  SELECT place_id, public.region_time_zone(latitude, longitude) AS tz
  FROM public.cafes
  WHERE latitude IS NOT NULL AND longitude IS NOT NULL
) z
WHERE z.place_id = c.place_id AND z.tz IS NOT NULL AND z.tz <> c.time_zone;

-- =====================================================
-- 3. cafe_open_now(hours, at, zone)
-- =====================================================

-- Same as the 2-argument version (20261112000000_cafe_open_now.sql), in the
-- given zone. No defaults, so calls with two arguments stay unambiguous.
CREATE OR REPLACE FUNCTION public.cafe_open_now(
  p_hours jsonb,
  p_at timestamptz,
  p_time_zone text
)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  WITH now_m AS (
    SELECT (extract(dow FROM t)::int * 1440
            + extract(hour FROM t)::int * 60
            + extract(minute FROM t)::int) AS m
    FROM (SELECT p_at AT TIME ZONE COALESCE(p_time_zone, 'Pacific/Auckland') AS t) local
  ),
  periods AS (
    SELECT p
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_hours -> 'periods') = 'array'
           THEN p_hours -> 'periods' ELSE '[]'::jsonb END
    ) AS p
    WHERE jsonb_typeof(p -> 'open') = 'object'
      AND (p -> 'open' ->> 'day') ~ '^[0-6]$'
      AND (p -> 'open' ->> 'time') ~ '^[0-9]{4}$'
  ),
  spans AS (
    SELECT
      o,
      CASE
        WHEN c IS NULL THEN NULL
        WHEN c <= o THEN c + 10080
        ELSE c
      END AS c
    FROM (
      SELECT
        (p -> 'open' ->> 'day')::int * 1440
          + substr(p -> 'open' ->> 'time', 1, 2)::int * 60
          + substr(p -> 'open' ->> 'time', 3, 2)::int AS o,
        CASE
          WHEN jsonb_typeof(p -> 'close') = 'object'
           AND (p -> 'close' ->> 'day') ~ '^[0-6]$'
           AND (p -> 'close' ->> 'time') ~ '^[0-9]{4}$'
          THEN (p -> 'close' ->> 'day')::int * 1440
               + substr(p -> 'close' ->> 'time', 1, 2)::int * 60
               + substr(p -> 'close' ->> 'time', 3, 2)::int
        END AS c
      FROM periods
    ) raw
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM spans) THEN NULL
    ELSE EXISTS (
      SELECT 1
      FROM spans, now_m
      WHERE spans.c IS NULL
         OR (now_m.m >= spans.o AND now_m.m < spans.c)
         OR (now_m.m + 10080 >= spans.o AND now_m.m + 10080 < spans.c)
    )
  END;
$$;

GRANT EXECUTE ON FUNCTION public.cafe_open_now(jsonb, timestamptz, text) TO authenticated, anon;

COMMENT ON FUNCTION public.cafe_open_now(jsonb, timestamptz, text) IS
  'Open (true), closed (false) or unknown (null) at p_at in p_time_zone, from Google legacy opening_hours.periods.';

-- =====================================================
-- 4. google_usage + bump_google_usage
-- =====================================================
CREATE TABLE IF NOT EXISTS public.google_usage (
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  day date NOT NULL,
  text_searches integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- Service role only (edge functions); no client policies.
ALTER TABLE public.google_usage ENABLE ROW LEVEL SECURITY;

-- Counts one Google-backed search for the user today (UTC) and returns true
-- while they are still within p_limit. Atomic, so concurrent calls can't
-- both slip under the cap.
CREATE OR REPLACE FUNCTION public.bump_google_usage(p_user uuid, p_limit integer)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO public.google_usage AS g (user_id, day, text_searches)
  VALUES (p_user, (now() AT TIME ZONE 'UTC')::date, 1)
  ON CONFLICT (user_id, day)
  DO UPDATE SET text_searches = g.text_searches + 1
  RETURNING text_searches <= p_limit;
$$;

REVOKE ALL ON FUNCTION public.bump_google_usage(uuid, integer) FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.bump_google_usage(uuid, integer) IS
  'Edge-function-only: count a Google-backed text search for p_user today; false once over p_limit.';

-- =====================================================
-- 5. cafe_open_status (per-cafe zone)
-- =====================================================

-- Live open/closed for the cafes on screen. Ids we don't know, or know no hours
-- for, come back with open_now null.
CREATE OR REPLACE FUNCTION public.cafe_open_status(p_place_ids text[])
RETURNS TABLE (place_id text, open_now boolean)
LANGUAGE sql
STABLE
AS $$
  SELECT c.place_id, public.cafe_open_now(c.opening_hours, now(), c.time_zone)
  FROM public.cafes c
  WHERE c.place_id = ANY (COALESCE(p_place_ids, '{}'));
$$;

REVOKE ALL ON FUNCTION public.cafe_open_status(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cafe_open_status(text[]) TO authenticated;

COMMENT ON FUNCTION public.cafe_open_status(text[]) IS
  'Live open_now (each cafe''s own time zone) for the given cafes; null when hours are unknown.';

-- =====================================================
-- 6. cafes_in_bbox (per-cafe zone)
-- =====================================================

-- Same as 20261018000000_map_search.sql, plus:
--   p_open_now    drop cafes known to be closed right now. Cafes with unknown
--                 hours stay, by product decision.
--   p_min_rating  drop cafes rated below this, and unrated cafes.
--   open_now      on every pin and card. Known cards ({known: true}) carry it
--                 too, because it changes over time while the rest doesn't.
--
-- The old 11-argument version is dropped so PostgREST never sees two
-- overloads and calls stay unambiguous.
DROP FUNCTION IF EXISTS public.cafes_in_bbox(
  double precision, double precision, double precision, double precision,
  text[], integer, integer, text[], boolean, integer, integer
);

CREATE OR REPLACE FUNCTION public.cafes_in_bbox(
  p_sw_lat double precision,
  p_sw_lng double precision,
  p_ne_lat double precision,
  p_ne_lng double precision,
  p_attributes text[] DEFAULT '{}',
  p_cursor integer DEFAULT 0,
  p_list_limit integer DEFAULT 20,
  p_known_ids text[] DEFAULT '{}',
  p_include_pins boolean DEFAULT true,
  p_pin_limit integer DEFAULT 500,
  p_full_pins integer DEFAULT 25,
  p_open_now boolean DEFAULT false,
  p_min_rating numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  WITH params AS (
    SELECT
      ST_MakeEnvelope(p_sw_lng, p_sw_lat, p_ne_lng, p_ne_lat, 4326)::geography AS box,
      ST_SetSRID(
        ST_MakePoint((p_sw_lng + p_ne_lng) / 2, (p_sw_lat + p_ne_lat) / 2),
        4326
      )::geography AS centre
  ),
  -- Computed once from the arguments only; see 20261018000000 for why.
  attr_match AS (
    SELECT cac.cafe_id
    FROM public.cafe_attribute_counts cac
    WHERE COALESCE(cardinality(p_attributes), 0) > 0
      AND cac.attribute = ANY (p_attributes)
      AND cac.votes >= 1
    GROUP BY cac.cafe_id
    HAVING count(DISTINCT cac.attribute) = cardinality(p_attributes)
  ),
  in_box AS (
    SELECT c.place_id, c.name, c.formatted_address, c.rating,
           c.latitude, c.longitude, c.thumbnail_url, c.geom,
           public.cafe_open_now(c.opening_hours, now(), c.time_zone) AS open_now
    FROM public.cafes c, params
    WHERE c.geom && params.box
      AND (
        COALESCE(cardinality(p_attributes), 0) = 0
        OR c.place_id IN (SELECT cafe_id FROM attr_match)
      )
      AND (p_min_rating IS NULL OR c.rating >= p_min_rating)
  ),
  matched AS (
    SELECT *
    FROM in_box
    WHERE NOT COALESCE(p_open_now, false) OR open_now IS DISTINCT FROM false
  ),
  review_counts AS (
    SELECT r.cafe_id, count(*)::integer AS n
    FROM public.reviews r
    WHERE r.cafe_id IN (SELECT place_id FROM matched)
    GROUP BY r.cafe_id
  ),
  ranked AS (
    SELECT m.*,
           COALESCE(rc.n, 0) AS review_count,
           row_number() OVER (
             ORDER BY m.rating DESC NULLS LAST, COALESCE(rc.n, 0) DESC, m.place_id
           ) AS rk
    FROM matched m
    LEFT JOIN review_counts rc ON rc.cafe_id = m.place_id
  ),
  pins AS (
    SELECT jsonb_build_object(
             'place_id', r.place_id,
             'name', r.name,
             'latitude', r.latitude,
             'longitude', r.longitude,
             'rating', r.rating,
             'open_now', r.open_now,
             'pin_tier', CASE WHEN r.rk <= p_full_pins THEN 'full' ELSE 'mini' END
           ) AS pin
    FROM ranked r
    WHERE p_include_pins
    ORDER BY r.rk
    LIMIT p_pin_limit
  ),
  page AS (
    SELECT m.*, ST_Distance(m.geom, params.centre) AS distance_meters
    FROM matched m, params
    ORDER BY m.geom <-> params.centre, m.place_id
    OFFSET GREATEST(p_cursor, 0)
    LIMIT GREATEST(p_list_limit, 0)
  ),
  cards AS (
    SELECT
      p.distance_meters,
      p.place_id,
      CASE
        WHEN p.place_id = ANY (COALESCE(p_known_ids, '{}'))
        THEN jsonb_build_object('place_id', p.place_id, 'known', true, 'open_now', p.open_now)
        ELSE jsonb_build_object(
          'place_id', p.place_id,
          'name', COALESCE(p.name, rv.cafe_name),
          'formatted_address', p.formatted_address,
          'rating', p.rating,
          'latitude', p.latitude,
          'longitude', p.longitude,
          'thumbnail_url', COALESCE(p.thumbnail_url, ph.public_url, rv.cafe_image),
          'distance_meters', p.distance_meters,
          'open_now', p.open_now,
          'attributes', COALESCE(at.attributes, '[]'::jsonb)
        )
      END AS card
    FROM page p
    LEFT JOIN LATERAL (
      SELECT cp.public_url
      FROM public.cafe_photos cp
      WHERE cp.place_id = p.place_id
      ORDER BY cp.position
      LIMIT 1
    ) ph ON p.thumbnail_url IS NULL
    LEFT JOIN LATERAL (
      SELECT r2.cafe_name, r2.cafe_image
      FROM public.reviews r2
      WHERE r2.cafe_id = p.place_id
      ORDER BY r2.created_at DESC
      LIMIT 1
    ) rv ON p.thumbnail_url IS NULL OR p.name IS NULL
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
               jsonb_build_object('attribute', x.attribute, 'votes', x.votes)
               ORDER BY x.votes DESC, x.attribute
             ) AS attributes
      FROM (
        SELECT cac.attribute, cac.votes
        FROM public.cafe_attribute_counts cac
        WHERE cac.cafe_id = p.place_id
        ORDER BY cac.votes DESC, cac.attribute
        LIMIT 5
      ) x
    ) at ON true
  ),
  totals AS (
    SELECT count(*)::integer AS total FROM matched
  )
  SELECT jsonb_build_object(
    'pins', COALESCE((SELECT jsonb_agg(pin) FROM pins), '[]'::jsonb),
    'list', COALESCE(
      (SELECT jsonb_agg(card ORDER BY distance_meters, place_id) FROM cards),
      '[]'::jsonb
    ),
    'total', totals.total,
    'next_cursor', CASE
      WHEN GREATEST(p_cursor, 0) + GREATEST(p_list_limit, 0) < totals.total
      THEN GREATEST(p_cursor, 0) + GREATEST(p_list_limit, 0)
    END
  )
  FROM totals;
$$;

REVOKE ALL ON FUNCTION public.cafes_in_bbox(
  double precision, double precision, double precision, double precision,
  text[], integer, integer, text[], boolean, integer, integer, boolean, numeric
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cafes_in_bbox(
  double precision, double precision, double precision, double precision,
  text[], integer, integer, text[], boolean, integer, integer, boolean, numeric
) TO authenticated;

COMMENT ON FUNCTION public.cafes_in_bbox(
  double precision, double precision, double precision, double precision,
  text[], integer, integer, text[], boolean, integer, integer, boolean, numeric
) IS
  'Map pins and one list page for the visible bounding box, with AND category, Open Now and min-rating filtering. Reads only Supabase tables.';
