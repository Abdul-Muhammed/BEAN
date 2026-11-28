# Google Cloud cost controls (manual setup)

These are one-time console actions that bound and protect Google API spend. They
complement the code changes (Supabase-as-source-of-truth + cached photos) by
making a runaway bill *impossible* even if something regresses or a key leaks.

Do these in the [Google Cloud Console](https://console.cloud.google.com/) for the
project that owns the Bean Maps/Places API key.

## 1. Set a billing budget + alerts

1. Billing -> Budgets & alerts -> Create budget.
2. Scope it to this project.
3. Set the amount low (we are a small testing app), e.g. **NZD 15/month**.
4. Add alert thresholds at **50% / 90% / 100%** (~NZD 7.50 / 13.50 / 15).
5. Add your email under "Manage notifications".

Budgets alert you but do not stop spend on their own. The quota caps below are the
hard stop.

## 2. Cap each API's daily quota (the hard stop)

APIs & Services -> for each API below -> Quotas & System Limits -> set
"Requests per day" to a safe ceiling.

With NZ + Sydney open and the budget still at NZD 15/month, size each cap so
that **30 x the daily cap stays under that SKU's monthly free usage** (shown on
the API's Billing/Pricing page in the console). Then a month of every cap being
hit still costs ~nothing, and the budget alert is only a backstop.

| API | Suggested requests/day cap |
| --- | --- |
| Places API - Text Search | 150 |
| Places API - Nearby Search | 150 (raise temporarily on seeding days) |
| Places API - Place Details | 150 |
| Places API - Place Photos | 300 |
| Geocoding API | 100 |
| Maps SDK for Android (map loads) | 2000 |

When a cap is hit, Google returns OVER_QUERY_LIMIT and the edge functions fall
back to whatever the database already holds, so the app degrades to DB-only
results for the rest of the day rather than failing.

Code-side limits that sit under these caps:

- `nearby-cafes`: Google is asked about a ~4 km map tile at most once per 30
  days for all users combined (`places_backfill_log`), and only inside an
  **enabled** `service_regions` row.
- `search-cafes`: queries under 3 characters never reach Google, and each user
  gets 20 Google-backed searches per day (`bump_google_usage`).

## 3. Restrict the API key

APIs & Services -> Credentials -> open the Maps/Places key.

- **Application restriction:** Android apps. Add the package name
  `nz.co.beanapp.app` and the SHA-1 fingerprint of the signing certificate
  (get it from EAS: `eas credentials`, or from the Play Console app signing
  page).
- **API restriction:** restrict the key to *only* the APIs actually used by the
  client after this change. After the migration the client only needs
  **Maps SDK for Android**. The Places/Geocoding calls now happen server-side
  in the Supabase Edge Functions using the separate `GOOGLE_PLACES_API_KEY`
  secret (set in the Supabase dashboard, never shipped in the app bundle).

## 4. Separate keys for client vs server

- **Client key** (`EXPO_PUBLIC_GOOGLE_MAPS_API_KEY`): restricted to Android app +
  Maps SDK for Android only. Ships in the bundle, so it must be locked down.
- **Server key** (`GOOGLE_PLACES_API_KEY`): set only as a Supabase Edge Function
  secret. Restrict it to the Places + Geocoding APIs. It never ships to clients.

## 5. Delete the old standalone Places key

Once the app is rebuilt and verified to no longer call Google Places directly
(see `services/googlePlaces.ts` - all calls go through Supabase), delete the old
`EXPO_PUBLIC_GOOGLE_PLACES_API_KEY` from the client environment / EAS secrets so
no Places-capable key is ever shipped in the bundle again.

## 6. Verify after deploy

- Cloud Console -> APIs & Services -> Metrics: confirm Places Text/Nearby/Details
  and Photo request counts drop sharply and flatten as the Supabase cache fills.
- Billing -> Reports: filter by SKU to confirm which API (if any) still costs
  money. If Maps SDK for Android is the only remaining material cost, consider
  the deferred Mapbox-on-Android option.

## 7. Opening a new region (e.g. Sydney)

Regions live in `public.service_regions`. A disabled region costs nothing:
the edge functions never call Google for it, and its cafes are filtered out.

1. Apply the migrations and deploy `nearby-cafes`, `search-cafes` and
   `cafe-details`.
2. Confirm the quota caps above are in place (Cloud Console -> Quotas).
3. Dry run the seed to see the request count and estimate:
   `node scripts/seed-region.mjs --region syd --dry-run`
   (needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the environment).
4. Seed in batches that fit the Nearby daily cap, densest suburbs first, e.g.
   `node scripts/seed-region.mjs --region syd --max-calls 140 --pages 1`
   once a day until it reports 0 tiles left. It is resumable: finished tiles
   are skipped. Add `GOOGLE_PLACES_API_KEY` for real runs.
   Greater Sydney is ~480 tiles / ~570 search points, so ~570-1150 requests
   in total depending on `--pages`.
5. Don't bulk-run `backfill-cafe-hours` for the new region on this budget
   (one Details call per cafe). Hours fill in when a cafe is opened; Open Now
   keeps cafes with unknown hours.
6. Switch it on:
   `update public.service_regions set enabled = true where id = 'syd';`
   The edge functions pick it up within ~5 minutes.
7. Kill switch if spend looks wrong: set `enabled = false` again. No app
   release needed.
