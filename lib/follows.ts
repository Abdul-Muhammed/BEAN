import { supabase } from './supabase';
import { UserReview } from '../data/mockData';
import { orderedItemsFromRow } from '../utils/orderedItems';

/** Minimal public-facing profile shape used by list rows and the user profile screen. */
export interface PublicUser {
  id: string;
  username: string;
  first_name: string | null;
  last_name: string | null;
  profile_image_url: string | null;
}

const PUBLIC_USER_COLUMNS = 'id, username, first_name, last_name, profile_image_url';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Mirrors ReviewContext.formatReviewDate so other users' diary cards read the
// same way as your own. Bare 'YYYY-MM-DD' visit dates show literally (no TZ shift).
function formatReviewDate(iso: string | null | undefined): string {
  if (!iso) return 'Just now';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (dateOnly) {
    const [, , m, d] = dateOnly;
    return `${Number(d)} ${MONTH_NAMES[Number(m) - 1]}`;
  }
  const date = new Date(iso);
  if (isNaN(date.getTime())) return 'Just now';
  return `${date.getDate()} ${MONTH_NAMES[date.getMonth()]}`;
}

async function getMyId(): Promise<string> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error('Not authenticated');
  return user.id;
}

/** Create a follow edge (me -> targetId). Idempotent via upsert on the PK. */
export async function followUser(targetId: string): Promise<void> {
  const me = await getMyId();
  const { error } = await supabase
    .from('follows')
    .upsert(
      { follower_id: me, following_id: targetId },
      { onConflict: 'follower_id,following_id', ignoreDuplicates: true }
    );
  if (error) throw new Error(`Failed to follow: ${error.message}`);
}

/** Remove the follow edge (me -> targetId). */
export async function unfollowUser(targetId: string): Promise<void> {
  const me = await getMyId();
  const { error } = await supabase
    .from('follows')
    .delete()
    .eq('follower_id', me)
    .eq('following_id', targetId);
  if (error) throw new Error(`Failed to unfollow: ${error.message}`);
}

/** IDs of everyone the signed-in user currently follows (seeds FollowContext). */
export async function getFollowingIds(): Promise<string[]> {
  const me = await getMyId();
  const { data, error } = await supabase
    .from('follows')
    .select('following_id')
    .eq('follower_id', me);
  if (error) throw new Error(`Failed to load following: ${error.message}`);
  return (data ?? []).map((row: any) => row.following_id as string);
}

/** Whether `targetId` follows the signed-in user (drives "Follow Back"). */
export async function doesUserFollowMe(targetId: string): Promise<boolean> {
  const me = await getMyId();
  const { count, error } = await supabase
    .from('follows')
    .select('*', { count: 'exact', head: true })
    .eq('follower_id', targetId)
    .eq('following_id', me);
  if (error) {
    console.warn('Failed to check follow-back state:', error.message);
    return false;
  }
  return (count ?? 0) > 0;
}

/** Live follower/following counts for any user via head-only count queries. */
export async function getFollowCounts(
  userId: string
): Promise<{ followers: number; following: number }> {
  const [followersRes, followingRes] = await Promise.all([
    supabase
      .from('follows')
      .select('*', { count: 'exact', head: true })
      .eq('following_id', userId),
    supabase
      .from('follows')
      .select('*', { count: 'exact', head: true })
      .eq('follower_id', userId),
  ]);
  return {
    followers: followersRes.count ?? 0,
    following: followingRes.count ?? 0,
  };
}

// There's no FK from follows -> profiles (both point at auth.users), so PostgREST
// can't embed the profile. Fetch the edge ids, then the profiles, in two steps.
async function fetchProfilesByIds(ids: string[]): Promise<PublicUser[]> {
  if (ids.length === 0) return [];
  const { data, error } = await supabase
    .from('profiles')
    .select(PUBLIC_USER_COLUMNS)
    .in('id', ids);
  if (error) throw new Error(`Failed to load profiles: ${error.message}`);
  const byId = new Map((data ?? []).map((p: any) => [p.id, p as PublicUser]));
  // Preserve the incoming (recency) order of `ids`.
  return ids.map((id) => byId.get(id)).filter((p): p is PublicUser => Boolean(p));
}

/** Users who follow `userId`, newest follow first. */
export async function getFollowers(userId: string): Promise<PublicUser[]> {
  const { data, error } = await supabase
    .from('follows')
    .select('follower_id')
    .eq('following_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`Failed to load followers: ${error.message}`);
  return fetchProfilesByIds((data ?? []).map((r: any) => r.follower_id));
}

/** A follow event surfaced on the Notifications screen ("@user followed you"). */
export interface FollowNotification {
  user: PublicUser;
  createdAt: string;
}

/** Follow events targeting the signed-in user, newest first. Unlike
 *  getFollowers, this keeps the follow timestamp for relative-time display. */
export async function getFollowNotifications(): Promise<FollowNotification[]> {
  const me = await getMyId();
  const { data, error } = await supabase
    .from('follows')
    .select('follower_id, created_at')
    .eq('following_id', me)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`Failed to load notifications: ${error.message}`);
  const rows = data ?? [];
  const profiles = await fetchProfilesByIds(rows.map((r: any) => r.follower_id));
  const byId = new Map(profiles.map((p) => [p.id, p]));
  return rows
    .map((r: any) => ({ user: byId.get(r.follower_id), createdAt: r.created_at as string }))
    .filter((n): n is FollowNotification => Boolean(n.user));
}

/** Count of follows targeting the signed-in user newer than `since` (ms epoch),
 *  i.e. unread follow notifications. Head-only count, mirrors getFollowCounts. */
export async function getUnreadFollowCount(since: number): Promise<number> {
  const me = await getMyId();
  const { count, error } = await supabase
    .from('follows')
    .select('*', { count: 'exact', head: true })
    .eq('following_id', me)
    .gt('created_at', new Date(since).toISOString());
  if (error) {
    console.warn('Failed to count unread follows:', error.message);
    return 0;
  }
  return count ?? 0;
}

/** Users `userId` follows, newest follow first. */
export async function getFollowing(userId: string): Promise<PublicUser[]> {
  const { data, error } = await supabase
    .from('follows')
    .select('following_id')
    .eq('follower_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`Failed to load following: ${error.message}`);
  return fetchProfilesByIds((data ?? []).map((r: any) => r.following_id));
}

/** Search profiles by username / first / last name. Excludes self and the
 *  temp_* placeholder handles assigned before onboarding picks a username. */
export async function searchProfiles(query: string): Promise<PublicUser[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const me = await getMyId();
  // Escape PostgREST/ilike wildcards so the user's literal text is matched.
  const escaped = trimmed.replace(/[\\%_,]/g, (ch) => `\\${ch}`);
  const pattern = `%${escaped}%`;

  const { data, error } = await supabase
    .from('profiles')
    .select(PUBLIC_USER_COLUMNS)
    .neq('id', me)
    .not('username', 'ilike', 'temp\\_%')
    .or(
      `username.ilike.${pattern},first_name.ilike.${pattern},last_name.ilike.${pattern}`
    )
    .limit(30);
  if (error) throw new Error(`Failed to search users: ${error.message}`);
  return (data ?? []) as PublicUser[];
}

/** Recently-joined, onboarded users you don't already follow (and not yourself). */
export async function getRecommended(): Promise<PublicUser[]> {
  const me = await getMyId();
  const followingIds = await getFollowingIds();
  const excluded = new Set([me, ...followingIds]);

  const { data, error } = await supabase
    .from('profiles')
    .select(PUBLIC_USER_COLUMNS)
    .eq('onboarding_completed', true)
    .not('username', 'ilike', 'temp\\_%')
    .order('created_at', { ascending: false })
    .limit(40);
  if (error) throw new Error(`Failed to load recommendations: ${error.message}`);

  return (data ?? [])
    .filter((p: any) => !excluded.has(p.id))
    .slice(0, 20) as PublicUser[];
}

/** Full profile row for any user (used by the read-only profile screen). */
export async function getPublicProfile(userId: string) {
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load profile: ${error.message}`);
  return data;
}

/** Another user's reviews mapped to the UserReview shape the profile sections
 *  expect, newest-first. RLS allows any signed-in user to read reviews. */
export async function getUserReviews(userId: string): Promise<UserReview[]> {
  const { data, error } = await supabase
    .from('reviews')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`Failed to load reviews: ${error.message}`);

  const mapped: UserReview[] = (data ?? []).map((row: any) => ({
    id: row.id,
    cafeId: row.cafe_id,
    cafePlaceId: row.cafe_place_id || undefined,
    cafeName: row.cafe_name,
    cafeImage: row.cafe_image || '',
    rating: typeof row.rating === 'string' ? parseFloat(row.rating) : row.rating,
    text: row.text || '',
    orderedItems: orderedItemsFromRow(row),
    date: formatReviewDate(row.visit_date || row.created_at),
    visitDate: row.visit_date || undefined,
    attributes: row.attributes || undefined,
    photos: row.photos || undefined,
  }));
  return Array.from(new Map(mapped.map((r) => [r.id, r])).values());
}

/** A single review plus the profile of whoever wrote it. Backs shared review
 *  links: the recipient isn't the author, so `/diary/[id]` can't find the row
 *  in the local `userReviews` cache and has to fetch it. */
export interface ReviewWithAuthor {
  review: UserReview;
  author: PublicUser | null;
  /** reviews.user_id, present even when the author's profile is missing. */
  authorId: string;
}

/** Fetch one review by id, regardless of who wrote it. Returns null when the
 *  review doesn't exist (deleted, or a bad link). Requires a signed-in session:
 *  the reviews/profiles RLS policies are both `TO authenticated`. */
export async function getReviewById(reviewId: string): Promise<ReviewWithAuthor | null> {
  const { data, error } = await supabase
    .from('reviews')
    .select('*')
    .eq('id', reviewId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load review: ${error.message}`);
  if (!data) return null;

  const row = data as any;
  const review: UserReview = {
    id: row.id,
    cafeId: row.cafe_id,
    cafePlaceId: row.cafe_place_id || undefined,
    cafeName: row.cafe_name,
    cafeImage: row.cafe_image || '',
    rating: typeof row.rating === 'string' ? parseFloat(row.rating) : row.rating,
    text: row.text || '',
    orderedItems: orderedItemsFromRow(row),
    date: formatReviewDate(row.visit_date || row.created_at),
    visitDate: row.visit_date || undefined,
    attributes: row.attributes || undefined,
    photos: row.photos || undefined,
  };

  // A missing author profile shouldn't sink the whole screen — the byline just
  // gets omitted.
  let author: PublicUser | null = null;
  const { data: profile } = await supabase
    .from('profiles')
    .select(PUBLIC_USER_COLUMNS)
    .eq('id', row.user_id)
    .maybeSingle();
  if (profile) author = profile as PublicUser;

  return { review, author, authorId: row.user_id };
}

export interface PublicCafeCounts {
  favourites: number;
  saved: number;
}

/**
 * Favourite and saved counts for any user.
 *
 * The favorites and bookmarks tables are owner-only under RLS, so these counts
 * cannot be read directly for someone else. This calls a security-definer
 * function that returns the two totals and nothing else, so a viewer learns how
 * many cafes a person saved but never which ones.
 *
 * Returns zeroes if the function is missing, which is what happens until the
 * accompanying migration has been applied.
 */
export async function getPublicCafeCounts(userId: string): Promise<PublicCafeCounts> {
  const { data, error } = await supabase.rpc('public_cafe_counts', { target: userId });

  if (error) {
    console.warn('Failed to load public cafe counts:', error.message);
    return { favourites: 0, saved: 0 };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return {
    favourites: Number(row?.favourites ?? 0),
    saved: Number(row?.saved ?? 0),
  };
}
