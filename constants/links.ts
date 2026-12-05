// Central place for all outbound links surfaced in the About screen and
// elsewhere. Keeping them in one file means we never hardcode a URL inside a
// component. A link set to `null` doesn't exist yet and its row is hidden, so
// testers and App Review never hit a dead page.

import Constants from 'expo-constants';

export const EXTERNAL_LINKS: {
  privacyPolicy: string;
  termsOfService: string;
  appStoreReview: string | null;
  instagram: string;
  tiktok: string;
  feedback: string | null;
} = {
  privacyPolicy: 'https://significant-workshops-973927.framer.app/privacy',
  termsOfService: 'https://significant-workshops-973927.framer.app/terms',
  // App Store review deep link, e.g.
  // 'https://apps.apple.com/app/id<APP_ID>?action=write-review'. Set it once
  // Bean is live on the App Store.
  appStoreReview: null,
  instagram: 'https://www.instagram.com/getbean.app',
  tiktok: 'https://tiktok.com/@bean.app',
  feedback: null,
};


// Store listings used as the fallback when a shared review link is opened on a
// device without the app. TODO: replace once Bean is published — the App Store
// id is still a placeholder.
export const STORE_LINKS = {
  ios: 'https://apps.apple.com/app/id000000000',
  android: 'https://play.google.com/store/apps/details?id=nz.co.beanapp.app',
} as const;

/**
 * Public, shareable URL for a single review.
 *
 * Points at the `review-link` Supabase Edge Function rather than a `beanapp://`
 * scheme URL on purpose: a custom-scheme link does nothing at all on a device
 * without the app installed, whereas this https URL opens in a browser and
 * redirects — into the app if it's installed, to the store if it isn't.
 */
export function reviewLinkUrl(reviewId: string): string {
  return `${functionsBase()}/review-link/${reviewId}`;
}

/**
 * Public, shareable URL for a user's profile, served by the `profile-link`
 * Edge Function. Same reasoning as `reviewLinkUrl`: it opens the app at
 * user/[id] when installed and falls back to the store otherwise.
 */
export function profileLinkUrl(userId: string): string {
  return `${functionsBase()}/profile-link/${userId}`;
}

function functionsBase(): string {
  const base =
    process.env.EXPO_PUBLIC_SUPABASE_URL ||
    (Constants.expoConfig?.extra as { supabaseUrl?: string } | undefined)?.supabaseUrl ||
    '';
  return `${base.replace(/\/+$/, '')}/functions/v1`;
}
