// Real Google Places lookup for named-venue items (meals, and any activity
// whose title names a specific business - see the "NAME SPECIFIC VENUES"
// rule in prompt.ts) - the one thing the model's own web_search tool can't
// reliably give us: an actual Google rating, open/closed status, and price
// tier. Entirely optional: no-ops (returns the itinerary unchanged) if
// GOOGLE_PLACES_API_KEY isn't set, so a missing key never breaks generation.
//
// Hard rule (non-negotiable): if a title names a specific business, that
// business must be confirmed to exist, open, and well-rated, with a real
// Maps link - or it doesn't appear at all. "Places found nothing," "found
// something that doesn't look like the same business," "closed (temporarily
// or permanently)," and "rated below the bar" are all treated the same way:
// the item is silently dropped from the itinerary. No warning is surfaced
// for this - the traveler doesn't need to know an item was swapped out, just
// see an itinerary made only of confirmed real places. Deliberately a single
// Places lookup per item with no follow-up model call for a replacement
// suggestion: an earlier version tried one real alternative via a small
// extra model round-trip per failing venue, but that meaningfully slowed
// generation (confirmed: ~90s vs ~40s on a trip with a few failures) for a
// step whose whole point was supposed to be fast. All lookups run in
// parallel regardless.
//
// Text Search alone is NOT a reliable geographic filter: confirmed in
// practice, it matched a same-or-similarly-named venue in a completely
// wrong place - a different city on the same island (~100km+ away), and
// once a same-named restaurant in New York for a Cyprus trip. namesLikelyMatch
// only checks the name, not the place, so a name match there wasn't enough
// to catch it. Fixed with a real geographic cross-check: the item's stated
// location is geocoded (Open-Meteo, free, no key - same provider already
// used for weather) to bias the Places search toward the right area AND to
// hard-reject a match that lands too far from where it should be, even if
// the name lined up.

import { runWithLimit } from "./concurrency";
import { isMustSeeItem } from "./mustSee";
import type { GoogleBusinessStatus, GooglePriceLevel, Itinerary, ItineraryItem } from "../types";

// Below this, a venue is dropped rather than shown.
//
// Two floors, because the two kinds of venue are not the same decision. A
// restaurant is SUBSTITUTABLE - there is always another good one, so the
// bar can be set where a traveler would set it. A landmark is not: the
// Pantheon is the Pantheon, and dropping it because its average sits at 4.1
// would remove the reason the day exists and leave a hole nothing can fill.
const MIN_RATING_MEAL = 4.3;
const MIN_RATING_ACTIVITY = 4.2;

// ...and above this review count, rating is not allowed to reject an
// activity at all. A place with this many reviews is a real destination in
// its own right - a major museum, a basilica, a ruin - and its average says
// something about queues and crowds rather than about whether it is worth
// seeing. This is a latent bug being closed rather than a preference: the
// single 4.2 floor applied to landmarks too, so a heavily-reviewed sight
// rated just under it would have been silently deleted from the itinerary
// with no warning and no replacement.
const LANDMARK_RATING_COUNT = 25000;

function minRatingFor(item: ItineraryItem): number {
  return item.type === "meal" ? MIN_RATING_MEAL : MIN_RATING_ACTIVITY;
}

// ...but only once the average is built on enough reviews to mean anything.
// Without this, the rating gate was strictly backwards at the low-sample
// end: a 5.0 from 2 reviews sailed through while a 3.9 from 5,000 was
// dropped, and the UI then printed that 2-review average next to the venue
// as if it were a credential. On a product whose entire pitch is that its
// signals are earned, an unearned one is worse than none - so below this
// count the rating is neither trusted for the accept/reject decision nor
// shown to the traveler. The venue itself still stands (it's a real,
// confirmed business, with its real Maps link); we just don't pretend to
// know how good it is.
const MIN_RATING_COUNT = 20;

function hasReliableRating(place: PlacesApiPlace): boolean {
  return place.rating != null && (place.userRatingCount ?? 0) >= MIN_RATING_COUNT;
}

// A same-named match further than this from the item's stated location is
// treated as the wrong venue entirely, regardless of name similarity - chosen
// to comfortably cover a city's metro/outskirts sprawl while still rejecting
// a different city on the same island (Paphos-to-Nicosia-area is ~100km+)
// or, worse, a different country.
const MAX_MATCH_DISTANCE_KM = 60;
// Soft bias radius handed to Places itself, in meters - generous since the
// hard cutoff above is what actually enforces correctness.
const LOCATION_BIAS_RADIUS_M = 30000;

const PLACES_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";

// Both of these sit on the generation critical path, once per named venue,
// and neither had a timeout - so a slow or unresponsive Google could hold a
// traveler's generation open indefinitely with nothing to cap it. Amadeus
// was given timeouts after exactly this failure mode was confirmed to push
// real generations past two minutes (see engine/flightPricing.ts); these
// were simply missed at the time.
//
// Generous rather than tight: the goal is to bound a hang, not to abandon a
// call that is merely taking its time. Every lookup runs in parallel, so
// the worst case is one of these, not N of them.
const PLACES_TIMEOUT_MS = 8000;
const GEOCODE_TIMEOUT_MS = 5000;

// How many Places lookups are in flight at once.
//
// This was unbounded, which was fine while a trip named ten venues and
// stopped being fine the moment days filled out properly: a three-day Rome
// trip now fires closer to twenty simultaneously, and Google rate-limits
// per second. A 429 is indistinguishable from an outage in this code - the
// item ships unverified - so hitting the limit quietly costs BOTH the badge
// and up to a full timeout of wall clock, per affected venue. Confirmed in
// practice: two cafes on one trip came back with no rating, no hours and no
// Maps link while every other venue resolved.
const MAX_PARALLEL_PLACES = 6;

// A rate limit is worth waiting out - it means the answer exists and we
// asked too fast. A timeout is not retried, for the same reason it isn't
// elsewhere: a call that hung once rarely succeeds by being repeated.
const PLACES_RETRY_BACKOFF_MS = [400, 1200];
const FIELD_MASK =
  "places.rating,places.userRatingCount,places.businessStatus,places.priceLevel,places.id," +
  "places.displayName,places.location,places.regularOpeningHours,places.photos";

interface GeoPoint {
  latitude: number;
  longitude: number;
}

/** Google's weekly hours. `day` is 0 = Sunday through 6 = Saturday. A
 * period whose close.day differs from its open.day runs past midnight,
 * which is normal for bars and late kitchens and is handled explicitly
 * below rather than being quietly mis-read as "closed". */
export interface PlacesOpeningPeriod {
  open?: { day?: number; hour?: number; minute?: number };
  close?: { day?: number; hour?: number; minute?: number };
}

export interface PlacesApiPlace {
  rating?: number;
  userRatingCount?: number;
  businessStatus?: "OPERATIONAL" | "CLOSED_TEMPORARILY" | "CLOSED_PERMANENTLY";
  priceLevel?: string; // e.g. "PRICE_LEVEL_INEXPENSIVE" - see mapPriceLevel
  id?: string;
  displayName?: { text?: string };
  location?: GeoPoint;
  /** Photo resource names, e.g. "places/ChIJ.../photos/AeJ...". Not URLs:
   * fetching the bytes is a separate, separately billed request, which is
   * why only the name is stored here and the actual image is pulled on
   * demand through the app's own proxy. */
  photos?: { name?: string }[];
  regularOpeningHours?: {
    periods?: PlacesOpeningPeriod[];
    weekdayDescriptions?: string[];
  };
}

interface PlacesApiResponse {
  places?: PlacesApiPlace[];
}

/** Great-circle distance in km - used to sanity-check a Places match against
 * where the item actually says it is, not just whether the name matches. */
function distanceKm(a: GeoPoint, b: GeoPoint): number {
  const R = 6371;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function geocodeRaw(query: string): Promise<GeoPoint | null> {
  try {
    const res = await fetch(
      `${GEOCODE_URL}?name=${encodeURIComponent(query)}&count=1&language=en&format=json`,
      { signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS) }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { results?: Array<{ latitude: number; longitude: number }> };
    const r = data.results?.[0];
    return r ? { latitude: r.latitude, longitude: r.longitude } : null;
  } catch {
    return null;
  }
}

/** The "City" part of a "Neighborhood, City" location string (or the whole
 * string if there's no comma) - per the "location" schema instruction
 * requiring the destination city always be included. Used both as the
 * primary geocoding query AND as the cache key, so every item in the same
 * city (regardless of which neighborhood each names) shares one geocode
 * lookup instead of one per distinct location string - the difference
 * between one network round-trip per destination city and one per
 * neighborhood, which matters since this sits in the generation critical
 * path. */
function cityPart(location: string): string {
  const commaIndex = location.lastIndexOf(",");
  return commaIndex === -1 ? location.trim() : location.slice(commaIndex + 1).trim();
}

/** Geocodes an item's location, memoized per city within one checkVenues
 * call. Tries the extracted city name first (the common, fast-resolving
 * case) and only falls back to the full raw string - a second sequential
 * fetch - if that fails, since a neighborhood name is rarely more
 * geocodable than the city it's in. Returns null (skip the geo cross-check
 * for this item) rather than throwing if both fail - a geocoding hiccup
 * should never block generation. */
function geocode(location: string, cache: Map<string, Promise<GeoPoint | null>>): Promise<GeoPoint | null> {
  // A destination already in the cache wins over the last comma segment.
  //
  // cityPart takes what follows the FINAL comma, so "Trastevere, Rome,
  // Italy" - a location merely more precise than the prompt's example -
  // resolved to "Italy". Open-Meteo answers that (a country centroid, or
  // the town called Italy in Texas), so the full-string fallback never
  // ran, the bad point was cached for the whole trip, and every venue then
  // sat further than MAX_MATCH_DISTANCE_KM from it and was rejected on
  // distance despite a perfect name match. The same total loss as a name
  // mismatch, from a more specific address.
  //
  // prewarmGeocodes seeds this cache with the brief's own destinations, so
  // the city the traveler actually asked for is usually already a key.
  const segments = location.split(",").map((part) => part.trim()).filter(Boolean);
  const known = segments.find((segment) => cache.has(segment));
  const key = known ?? cityPart(location);
  const cached = cache.get(key);
  if (cached) return cached;

  const promise = (async () => {
    const direct = await geocodeRaw(key);
    if (direct) return direct;
    if (key === location.trim()) return null; // nothing left to try
    return geocodeRaw(location);
  })();

  cache.set(key, promise);
  return promise;
}

/** Loose overlap check between the venue name in the item's title and what
 * Text Search actually matched - normalizes case/accents/punctuation and
 * checks for a meaningful shared word, rather than an exact match (titles
 * and Google's listed name legitimately differ in small ways - "Restaurante
 * Vegetariano Apfel" vs "Apfel Vegetariano"). This exists specifically to
 * catch Text Search matching a WRONG business entirely (a stale/duplicate
 * listing, a similarly-named place in a different area) - confirmed to
 * happen in practice: three real, currently-operating restaurants all came
 * back "permanently closed" in one run, which is far more consistent with
 * mismatched listings than three coincidentally-wrong real closures. */
export function namesLikelyMatch(venueName: string, placeName: string): boolean {
  const a = normalizeName(venueName);
  const b = normalizeName(placeName);

  // Nothing comparable left on one side. Returning false here meant
  // ASSERTING a mismatch, and this function's only consequence is deletion
  // - so an inability to compare two names used to delete the item. Text
  // Search already matched by name; not being able to tokenize its answer
  // is not evidence it matched the wrong business.
  if (!a || !b) return true;

  const words = (t: string) => t.split(" ").filter((w) => w.length > 2);
  const venueWords = new Set(words(a));
  const placeWords = words(b);
  if (venueWords.size > 0 && placeWords.length > 0) {
    return placeWords.some((w) => venueWords.has(w));
  }

  // Scripts that do not separate words, and names made entirely of short
  // ones. "寿司さいとう" has no spaces to split on, so word overlap cannot
  // answer the question and containment can.
  return a.includes(b) || b.includes(a);
}

/** Case, accents and punctuation removed, every script kept.
 *
 * The previous normalization was `[^a-z0-9\s]` -> " ", which replaces every
 * Cyrillic, Greek, Hebrew, Arabic and CJK character with a space. So a
 * Bulgarian venue name normalized to nothing, namesLikelyMatch returned
 * false against a PERFECT Google match, and checkVenues deleted the item -
 * every named meal and activity on a Bulgarian itinerary, silently. The
 * app ships Bulgarian as a first-class language and has curated guides for
 * Athens, Tokyo, Bangkok and Dubai, so this was not a hypothetical script.
 *
 * \p{L} and \p{N} keep letters and digits in any script; \p{M} strips the
 * combining marks that NFD just separated out. */
export function normalizeName(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pulls the venue's proper name out of a title phrased as "... at X" or
 * "... @ X" (the last such occurrence, so "Tattoo studio visit at Vodka
 * Tattoo" correctly yields "Vodka Tattoo") - deliberately general rather
 * than an enumerated prefix list (breakfast/lunch/tattoo session/etc.),
 * since that list missed real cases like "Tattoo studio visit at X" or any
 * other activity phrasing that doesn't start with one of the listed words.
 * Returns null (not a fallback to the full title) when no "at X" pattern is
 * found.
 *
 * LEGACY FALLBACK ONLY - English titles only, since "at" isn't how other
 * languages phrase this (confirmed: this used to be the ONLY detection
 * method, and it silently broke venue verification, Maps links, AND the
 * "hard rule, non-negotiable" real-business check entirely for every
 * non-English trip, since titles follow the trip's response language). The
 * primary path is item.venue_name below, a structured field the model sets
 * directly per prompt.ts's LANGUAGE-INDEPENDENT FIELDS instruction. This
 * regex only still runs for itineraries cached before that field existed. */
function extractVenueNameFromTitle(title: string): string | null {
  const atRegex = /\bat\b/gi;
  let lastIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = atRegex.exec(title)) !== null) {
    lastIndex = match.index;
  }
  if (lastIndex === -1) return null;
  const rest = title.slice(lastIndex + 2).trim();
  return rest.length > 0 ? rest : null;
}

/** Resolves the venue name to verify: prefers the model's own structured
 * venue_name field, falling back to the legacy title-regex only when that
 * field is absent (an itinerary cached before this field existed) - see
 * extractVenueNameFromTitle's header for why the regex alone isn't enough
 * on its own for a non-English trip. */
function resolveVenueName(item: { title: string; venue_name?: string | null }): string | null {
  if (item.venue_name) return item.venue_name;
  if (item.venue_name === undefined) return extractVenueNameFromTitle(item.title);
  return null; // venue_name explicitly null - model says this item doesn't name one
}

function mapPriceLevel(level?: string): GooglePriceLevel | undefined {
  switch (level) {
    case "PRICE_LEVEL_FREE":
      return "free";
    case "PRICE_LEVEL_INEXPENSIVE":
      return "inexpensive";
    case "PRICE_LEVEL_MODERATE":
      return "moderate";
    case "PRICE_LEVEL_EXPENSIVE":
      return "expensive";
    case "PRICE_LEVEL_VERY_EXPENSIVE":
      return "very_expensive";
    default:
      return undefined;
  }
}

function mapBusinessStatus(status?: string): GoogleBusinessStatus | undefined {
  switch (status) {
    case "OPERATIONAL":
      return "operational";
    case "CLOSED_TEMPORARILY":
      return "closed_temporarily";
    case "CLOSED_PERMANENTLY":
      return "closed_permanently";
    default:
      return undefined;
  }
}

// The documented Google Maps "Search" URL (not the `?q=place_id:` shorthand,
// which was confirmed NOT to work reliably - opening it just dumped the raw
// "place_id:XXX" string into the search box as literal text instead of
// resolving the place, giving "No results found"). This form requires a
// text query alongside query_place_id, which is why displayName is fetched.
function buildMapsUrl(placeName: string, placeId: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(placeName)}&query_place_id=${placeId}`;
}

/** Three outcomes, not two.
 *
 * "Places has no such business" and "Places did not answer" used to be the
 * same value - null - and null meant delete the item. So a Google outage,
 * a quota rejection, or one slow response did not degrade verification, it
 * stripped every named venue out of the itinerary and handed the traveler a
 * trip with no restaurants in it. The pipeline would have reported that as
 * a successful generation.
 *
 * An unanswered lookup now leaves the item exactly as it was: named, shown,
 * and simply not carrying a verification badge it never earned. That is the
 * honest outcome when the verifier itself is down. */
type PlaceLookup =
  | { status: "found"; place: PlacesApiPlace }
  | { status: "not_found" }
  | { status: "unavailable"; reason: string };

async function lookupPlace(
  apiKey: string,
  query: string,
  bias?: GeoPoint | null,
  attempt = 0
): Promise<PlaceLookup> {
  try {
    const res = await fetch(PLACES_SEARCH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": FIELD_MASK,
      },
      body: JSON.stringify({
        textQuery: query,
        maxResultCount: 1,
        ...(bias && {
          locationBias: { circle: { center: bias, radius: LOCATION_BIAS_RADIUS_M } },
        }),
      }),
      signal: AbortSignal.timeout(PLACES_TIMEOUT_MS),
    });
    // A 4xx/5xx is the API failing us, not a verdict on the venue - a 429
    // over quota or a 500 would otherwise read as "this restaurant does not
    // exist" for every item in the trip at once.
    if (!res.ok) {
      // 429 means we asked too fast, not that the venue isn't real; 5xx is
      // Google having a moment. Both are worth one short wait.
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < PLACES_RETRY_BACKOFF_MS.length) {
        await new Promise((r) => setTimeout(r, PLACES_RETRY_BACKOFF_MS[attempt]));
        return lookupPlace(apiKey, query, bias, attempt + 1);
      }
      return { status: "unavailable", reason: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as PlacesApiResponse;
    const place = data.places?.[0];
    return place ? { status: "found", place } : { status: "not_found" };
  } catch (e) {
    const reason = e instanceof Error && e.name === "TimeoutError" ? "timeout" : String(e);
    return { status: "unavailable", reason };
  }
}

/** A "named venue" is any meal or activity whose title actually names a
 * business (resolveVenueName found one) - NOT based on whether it costs
 * money. A free activity can still name a real business (e.g. "Tattoo
 * studio visit at Vodka Tattoo", a no-charge browse) and must be verified
 * exactly like a paid one; a genuinely generic title (a walk, a park visit)
 * resolves to null and is correctly left alone. */
function isNamedVenueItem(item: { type: string; title: string; venue_name?: string | null }): boolean {
  // Accommodation is verified ONLY off an explicit venue_name, never off
  // the legacy title regex the other types fall back to. That regex keys
  // on the last " at " in a title, which is a good signal in "Lunch at
  // Mocotó" and a bad one in "Second night at the central Chisinau hotel"
  // - it would extract "the central Chisinau hotel" and either burn a
  // lookup failing to match it or, worse, match some unrelated hotel and
  // hang a confident Maps link off it.
  if (item.type === "lodging") return Boolean(item.venue_name);
  return (item.type === "meal" || item.type === "activity") && resolveVenueName(item) !== null;
}

/** Accommodation is verified like any other venue but can NEVER be removed
 * on a failed lookup, unlike a meal or activity. Dropping a lodging item
 * doesn't just lose a suggestion - it silently breaks the itinerary's
 * arithmetic: one item per night is what the budget total and
 * checkBudgetIntegrity's night count are both built on, and a trip that
 * quietly loses a night's accommodation cost understates its own budget.
 * An unconfirmable hotel therefore keeps its item and simply loses its
 * name (see stripToUnverified), which downgrades it to the honest
 * generic accommodation it would have been anyway. */
function isLodging(item: ItineraryItem): boolean {
  return item.type === "lodging";
}

/** The title with the rejected venue taken out of it.
 *
 * A real Rome run: a repaired breakfast, "Quick coffee and cornetto at
 * Roscioli Caffè", failed the rating bar (3.9 against 4.3 for a meal), so
 * its name, link and rating were stripped - and the title still named it.
 * The page went on recommending the one place the check had just refused
 * to stand behind, now without the rating that would have said why.
 *
 * Only the name and the word joining it go ("at", "в", "@", a dash); the
 * rest of the sentence is the model's, in the trip's language, and stays.
 * The name is also tried shortened, because a title often uses the short
 * form ("Roscioli Caffè") of the full Places name. If nothing matches, or
 * the title was nothing BUT the name, it is returned unchanged rather than
 * emptied. */
export function titleWithoutVenue(title: string, venue: string | null | undefined): string {
  if (!title || !venue?.trim()) return title;
  const words = venue.trim().split(/\s+/);
  const candidates = [venue.trim(), words.slice(0, 2).join(" "), words[0]].filter(
    (c, i, all) => c.replace(/[^\p{L}\p{N}]/gu, "").length >= 4 && all.indexOf(c) === i
  );
  const lower = title.toLocaleLowerCase();
  for (const candidate of candidates) {
    const at = lower.indexOf(candidate.toLocaleLowerCase());
    if (at === -1) continue;
    const left = title
      .slice(0, at)
      .replace(/(?:\s+(?:at|in|from|to|в|във|при|от|на)|\s*[@\-\u2013:,])\s*$/iu, "")
      .trimEnd();
    const right = title.slice(at + candidate.length).trim().replace(/^[,:\-\u2013]\s*/, "");
    const result = [left, right].filter(Boolean).join(" ").replace(/\s{2,}/g, " ").trim();
    return result.replace(/[^\p{L}\p{N}]/gu, "").length >= 3 ? result : title;
  }
  return title;
}

/** Reverts an item to its unnamed form: no venue_name (so nothing
 * downstream treats it as a confirmed venue) and no Places fields. Named
 * for its original and still-primary caller, lodging, but also used for any
 * item the second pass must keep rather than delete (see keepUnverified).
 * For a meal or an activity the venue's name also comes out of the title
 * (see titleWithoutVenue); the rest of the title is left as written, in
 * the trip's own language. A lodging title is left whole: it is the
 * accommodation line, and "Stay" on its own would say less than a name the
 * budget is still built on. Its confidence tier still reflects the price
 * grounding, which is unaffected by whether the property itself checked
 * out. */
export function stripToUnverified(item: ItineraryItem): void {
  if (item.type !== "lodging") item.title = titleWithoutVenue(item.title, item.venue_name);
  item.venue_name = null;
  item.google_rating = undefined;
  item.google_rating_count = undefined;
  item.google_price_level = undefined;
  item.google_business_status = undefined;
  item.google_maps_url = undefined;
  // The opening hours go too, and they are the important ones.
  //
  // They are written onto the item BEFORE the reject conditions below run
  // (deliberately - see the comment at that assignment), so an item
  // rejected for a low rating, a permanent closure or being shut that day
  // used to keep them. On the page that renders as "✓ Open on this day ·
  // 7:00 AM - 9:00 PM" in the verified colour, which is the strongest
  // confidence signal the product has, sitting on a line whose name was
  // just stripped precisely because it could not be stood behind.
  //
  // It is also a claim about the wrong thing. Once venue_name is gone the
  // item no longer says it is that business, so that business's hours are
  // not a fact about it - and if the lookup matched something similarly
  // named, they never were.
  item.google_open_on_visit = undefined;
  item.google_opening_hours = undefined;
  item.google_minutes_until_close = undefined;
  // The coordinates and the photograph go too, and for the same reason.
  //
  // applyPlaceData writes these before the confidence checks run, so an
  // item rejected for being permanently closed or badly rated kept them.
  // DayMap plots anything with numeric coordinates and labels the pin from
  // the title; DayPhoto renders anything with a photo name. So the page
  // showed a pin and a hero photograph OF THE EXACT BUSINESS whose name
  // had just been stripped because it could not be stood behind - which
  // types.ts states is impossible ("a plotted point is itself a claim that
  // the place exists where the pin says").
  item.google_lat = undefined;
  item.google_lng = undefined;
  item.google_photo_name = undefined;
}

/** How long the venue stays open after the scheduled arrival, in minutes.
 *
 * "Open at 15:30" and "worth going at 15:30" are different questions, and
 * only the first was being asked. A real trip put the Colosseum, Roman
 * Forum and Palatine Hill at 15:30 against a 16:30 close - technically open,
 * practically an hour to see three sites on one ticket, and most of those
 * have a last-entry cutoff before closing anyway.
 *
 * Null when it can't be answered, on the same principle as isOpenAt: no
 * published hours, no parseable time, or open around the clock. */
export function minutesUntilClose(
  place: PlacesApiPlace,
  date: string,
  time: string | undefined
): number | null {
  const periods = place.regularOpeningHours?.periods;
  if (!periods || periods.length === 0) return null;
  if (periods.length === 1 && periods[0].open && !periods[0].close) return null; // 24h

  const minutes = scheduledMinutes(time);
  if (minutes == null) return null;
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  const weekday = new Date(parsed).getUTCDay();
  const visit = weekMinute(weekday, Math.floor(minutes / 60), minutes % 60);

  for (const period of periods) {
    const o = period.open;
    const c = period.close;
    if (!o || o.day == null || !c || c.day == null) continue;
    const start = weekMinute(o.day, o.hour ?? 0, o.minute ?? 0);
    let end = weekMinute(c.day, c.hour ?? 0, c.minute ?? 0);
    if (end <= start) end += 7 * 24 * 60;
    if (visit >= start && visit < end) return end - visit;
    const wrapped = visit + 7 * 24 * 60;
    if (wrapped >= start && wrapped < end) return end - wrapped;
  }
  return null;
}

/** Minutes past midnight on the given weekday, as one number, so an
 * overnight period ("Fri 18:00 - Sat 02:00") is a simple range comparison
 * instead of a special case. Sunday is 0, matching Google. */
function weekMinute(day: number, hour: number, minute: number): number {
  return day * 24 * 60 + hour * 60 + minute;
}

/** The hour an item is scheduled at, from either a clock time ("19:30") or
 * a time-of-day phrase. Returns null when neither is present - an item with
 * no time cannot be checked against opening hours, and guessing one would
 * manufacture a closure that isn't real. */
function scheduledMinutes(time: string | undefined): number | null {
  if (!time) return null;
  const m = /(\d{1,2})[:.](\d{2})/.exec(time);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2]);
    // AM/PM, because the schema asks for HH:MM and nothing enforces it.
    //
    // "7:30 PM" parsed to 450 minutes, i.e. half past seven in the
    // MORNING. isOpenAt then measured a dinner against a restaurant's
    // 18:00-23:00 hours, found it closed, and checkVenues deleted the item
    // - the day lost its dinner and nobody was told. The same digits also
    // mis-sorted the item to the top of the day.
    const meridiem = /\b(am|pm)\b/i.exec(time);
    if (meridiem && h >= 1 && h <= 12) {
      const isPm = meridiem[1].toLowerCase() === "pm";
      h = isPm ? (h === 12 ? 12 : h + 12) : h === 12 ? 0 : h;
    }
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) return h * 60 + min;
  }
  const t = time.toLowerCase();
  // "afternoon" is tested BEFORE "noon", and "noon" only with word
  // boundaries, because "afternoon" contains "noon" - which silently placed
  // every afternoon item at 13:00 and would have declared a venue open
  // through a 15:00-19:00 closure.
  //
  // Times are deliberately mid-slot rather than at the edges: a lunch place
  // that opens at 12:00 should not read as closed because "midday" was
  // taken to mean 11:00.
  if (/morning|закуск|matin|mañana/.test(t)) return 9 * 60 + 30;
  if (/afternoon|следобед/.test(t)) return 15 * 60 + 30;
  if (/midday|\bnoon\b|lunch|об[яе]д/.test(t)) return 13 * 60;
  if (/evening|dinner|вечер/.test(t)) return 19 * 60 + 30;
  if (/night|нощ/.test(t)) return 21 * 60 + 30;
  return null;
}

/** Whether the venue is open on `date` at the item's scheduled time.
 *
 * Returns undefined - not false - whenever the question can't be answered:
 * no published hours, no parseable visit time, a malformed period list.
 * That distinction is the whole point. "We don't know" and "it's shut" look
 * identical to a naive check, and conflating them would delete perfectly
 * good venues (parks, viewpoints, and plenty of small businesses publish no
 * hours at all) to solve a problem they don't have. */
export function isOpenAt(place: PlacesApiPlace, date: string, time: string | undefined): boolean | undefined {
  const periods = place.regularOpeningHours?.periods;
  if (!periods || periods.length === 0) return undefined;

  const minutes = scheduledMinutes(time);
  if (minutes == null) return undefined;

  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return undefined;
  const weekday = new Date(parsed).getUTCDay(); // 0 = Sunday, same as Google
  const visit = weekMinute(weekday, Math.floor(minutes / 60), minutes % 60);

  // A single period with an open block and no close means "open 24 hours".
  if (periods.length === 1 && periods[0].open && !periods[0].close) return true;

  for (const period of periods) {
    const o = period.open;
    const c = period.close;
    if (!o || o.day == null || !c || c.day == null) continue;
    const start = weekMinute(o.day, o.hour ?? 0, o.minute ?? 0);
    let end = weekMinute(c.day, c.hour ?? 0, c.minute ?? 0);
    // Closing "before" opening means the period wraps past Saturday night
    // into Sunday morning - add a week so the comparison stays linear.
    if (end <= start) end += 7 * 24 * 60;
    if (visit >= start && visit < end) return true;
    // The same wrapped period also has to be tested one week earlier, or a
    // Sunday-morning visit inside a Saturday-night period is missed.
    if (visit + 7 * 24 * 60 >= start && visit + 7 * 24 * 60 < end) return true;
  }
  return false;
}

function applyPlaceData(item: ItineraryItem, place: PlacesApiPlace): void {
  // Only surface a rating we'd actually stand behind - see MIN_RATING_COUNT.
  if (hasReliableRating(place)) {
    item.google_rating = place.rating;
    item.google_rating_count = place.userRatingCount;
  }
  item.google_price_level = mapPriceLevel(place.priceLevel);
  item.google_business_status = mapBusinessStatus(place.businessStatus);
  // Strings, not merely truthy - both go into a URL via
  // encodeURIComponent, which stringifies whatever it is handed, so a
  // non-string here would build a Maps link to "[object Object]" and hang
  // it off a verified badge.
  if (typeof place.id === "string" && typeof place.displayName?.text === "string" && place.displayName.text) {
    item.google_maps_url = buildMapsUrl(place.displayName.text, place.id);
  }

  // The coordinates were already in every response and were being thrown
  // away. Keeping them is what lets the trip page draw the day as a shape
  // rather than a list: an itinerary is a route through a city, and until
  // now the one thing the product knew about geography never reached the
  // page. Costs nothing - same request, same field mask tier.
  if (typeof place.location?.latitude === "number" && typeof place.location?.longitude === "number") {
    item.google_lat = place.location.latitude;
    item.google_lng = place.location.longitude;
  }

  // Just the name. Fetching the image is billed per photo, so the decision
  // about WHICH ones are worth pulling belongs to the page (see
  // /api/venue-photo), not to this pass - recording the name for every
  // matched venue is free and leaves that choice open.
  const photoName = place.photos?.find((p) => typeof p.name === "string" && p.name.length > 0)?.name;
  if (photoName) item.google_photo_name = photoName;
}

/** Runs `fn` over `items` with at most `limit` in flight. Same shape as the
 * day-call limiter in index.ts, kept local so this module stays independent
 * of the worker's entry point. */

/** Starts the geocode lookups for a trip's destinations before anything
 * needs them, and hands back the cache checkVenues will use.
 *
 * Every Places lookup awaits its city's geocode first - it's memoized, so
 * a trip pays one geocode per city rather than one per venue, but that one
 * still sat at the head of the verification stage with every lookup queued
 * behind it. The destinations are known the instant the job is read, so
 * this runs at t=0 alongside the flight lookup and the cache is warm by the
 * time verification starts.
 *
 * Failures are already handled downstream: a null geocode just skips the
 * distance cross-check for that city. */
export function prewarmGeocodes(destinations: string[]): Map<string, Promise<GeoPoint | null>> {
  const cache = new Map<string, Promise<GeoPoint | null>>();
  for (const city of destinations) {
    // Swallowed here as well as inside geocode(), so an unhandled rejection
    // can't escape a promise nobody is awaiting yet.
    void geocode(city, cache).catch(() => null);
  }
  return cache;
}

export interface CheckVenuesOptions {
  /** Verify only these items. Used for the second pass, which re-checks
   * just the venues the repair stage added or replaced - re-verifying the
   * whole trip would spend a Places lookup per item to confirm what the
   * first pass already confirmed. */
  only?: Set<ItineraryItem>;
  /** Downgrade a failed item to unnamed instead of deleting it.
   *
   * Used by the second pass, and it matters: the repairs exist to close
   * holes, and deleting a replacement that also fails verification would
   * reopen the exact hole the repair just closed - a day would lose its
   * dinner twice over, once to the original venue failing and once to its
   * replacement failing, with no third attempt coming.
   *
   * Keeping the item without its venue name is the honest middle: the
   * traveler still has a dinner in their evening, it just doesn't claim to
   * be a specific restaurant we stand behind. The gate reports it as a
   * generic venue, which is a warning worth seeing rather than a hole
   * nobody notices. */
  keepUnverified?: boolean;
  /** A cache pre-warmed by prewarmGeocodes, so the lookups don't have to
   * wait on a geocode round-trip that could have happened at job start. */
  geoCache?: Map<string, Promise<GeoPoint | null>>;
  /** The traveller's must-sees. An item that is one of them is never
   * deleted or stripped by this pass, whatever the check found: it is
   * their own requirement, and removing it because it is shut that day
   * left a real Rome trip with five empty hours where the Vatican was.
   * It stays, carrying what was found (closed that day, no match), so the
   * page can say so and the traveller can push back. */
  mustSee?: string[];
}

/** The latest Places refusal since it was last read: what Google said and
 * how many lookups it hit. Module-level, not per job: it is an outage
 * signal for /admin/health (see takePlacesTrouble in processJob), and two
 * jobs reporting the same outage is the same fact. */
let placesTrouble: { reason: string; unavailable: number; total: number } | null = null;

/** Returns the Places trouble seen since the last call, and clears it. */
export function takePlacesTrouble(): { reason: string; unavailable: number; total: number } | null {
  const t = placesTrouble;
  placesTrouble = null;
  return t;
}

export async function checkVenues(
  itinerary: Itinerary,
  options: CheckVenuesOptions = {}
): Promise<Itinerary> {
  const configuredKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!configuredKey) return itinerary;
  // Narrowed into a const because verifyOne below is a closure, and
  // TypeScript cannot know a closure runs before the binding could change.
  const apiKey: string = configuredKey;

  // Paired with its day, because the single most valuable thing this
  // function can check - is the place open when we're sending someone -
  // needs the date, and the previous flatMap threw it away.
  const targets = (itinerary.days ?? []).flatMap((day) =>
    day.items
      .filter((item) => isNamedVenueItem(item) && (!options.only || options.only.has(item)))
      .map((item) => ({ item, date: day.date }))
  );
  if (targets.length === 0) return itinerary;

  const toRemove = new Set<ItineraryItem>();
  const geoCache = options.geoCache ?? new Map<string, Promise<GeoPoint | null>>();
  let unavailable = 0;
  let lastReason = "";
  let threw = 0;

  // Bounded fan-out rather than Promise.all over every venue - see
  // MAX_PARALLEL_PLACES. Six at a time still resolves a full trip in a
  // couple of rounds while staying inside Google's per-second budget.
  //
  // EVERY ITEM IS ISOLATED, which runWithLimit alone does not do: it fails
  // fast by design - one throw sets `failed` and rethrows, and Promise.all
  // over the workers rejects. That is right for the DAY CALLS it was
  // written for, where a day that cannot be generated should abandon the
  // fan-out so the caller can fall back. It is wrong here, and this file
  // says so twice in its own words: "leave the item untouched rather than
  // deleting it", "those items ship unverified rather than being dropped".
  // Verification is per-item by construction and degrades per item.
  //
  // What it cost: the whole-itinerary pass and the post-repair pass are
  // both awaited inside processJob's try with no catch of their own - only
  // the per-day passes carry `.catch(() => {})`. So one unexpected throw on
  // one venue abandoned verification for every remaining item AND marked a
  // fully generated, fully paid itinerary "Unexpected error generating
  // itinerary". The two calls that cover the refinement and single-call
  // paths were the unprotected ones.
  //
  // Counted separately from `unavailable`, because they are different
  // facts: a 429 or a timeout is Google not answering, and a throw in here
  // is our own bug or a response shape nobody expected. Reporting them as
  // the same number is how one would hide behind the other.
  await runWithLimit(targets, MAX_PARALLEL_PLACES, async ({ item, date }) => {
    try {
      await verifyOne(item, date);
    } catch (e) {
      threw++;
      console.error(
        `[worker] venue verification threw for "${resolveVenueName(item) ?? item.title}" - ` +
          `leaving it unverified rather than abandoning the pass:`,
        e instanceof Error ? e.message : String(e)
      );
    }
  });

  /** One venue, checked. Extracted only so the loop above can isolate it;
   * the body is unchanged. */
  async function verifyOne(item: ItineraryItem, date: string): Promise<void> {
      // Safe: item is only in targets because isNamedVenueItem already
      // confirmed resolveVenueName(item) is non-null.
      const venueName = resolveVenueName(item)!;
      const bias = await geocode(item.location, geoCache);
      const lookup = await lookupPlace(apiKey, `${venueName}, ${item.location}`, bias);

      // Verifier down: leave the item untouched rather than deleting it.
      if (lookup.status === "unavailable") {
        unavailable++;
        lastReason = lookup.reason;
        return;
      }

      const place = lookup.status === "found" ? lookup.place : null;
      // A STRING, not merely present. `place.displayName.text` is read off a
      // payload cast with `as PlacesApiResponse`, and normalizeName does
      // `input.toLowerCase()` - so a non-string here threw out of
      // namesLikelyMatch, past lookupPlace's try (which only wraps the
      // fetch and the json), and into the fan-out. Found while writing the
      // isolation test below, which is what a reachable version of the
      // throw that isolation exists for looks like.
      const raw = place?.displayName?.text;
      const placeName = typeof raw === "string" && raw.trim() ? raw : null;
      const matched = place && placeName && namesLikelyMatch(venueName, placeName);

      // Lodging is downgraded to unnamed instead of dropped - see
      // isLodging/stripToUnverified for why removal isn't an option.
      const reject = (target: ItineraryItem) => {
        if (options.mustSee?.length && isMustSeeItem(target, options.mustSee)) {
          console.warn(
            `[worker] must-see "${target.title}" failed verification (open on the day: ${String(target.google_open_on_visit)}) - ` +
              `kept, not removed, because the traveller asked for it by name`
          );
          return;
        }
        if (isLodging(target) || options.keepUnverified) stripToUnverified(target);
        else toRemove.add(target);
      };

      if (!place || !matched) {
        reject(item); // couldn't confirm this business exists at all
        return;
      }

      // Name matched, but a same/similarly-named venue can still exist
      // somewhere entirely wrong - the failure mode confirmed in practice
      // (a different city, once a different country). Reject on distance
      // regardless of how well the name matched.
      if (bias && place.location && distanceKm(bias, place.location) > MAX_MATCH_DISTANCE_KM) {
        reject(item);
        return;
      }

      applyPlaceData(item, place);

      // Open on the actual day and hour we're sending them. Checked after
      // applyPlaceData so the hours are recorded on the item either way -
      // a traveler seeing "closed Mondays" next to a venue understands the
      // plan; one seeing nothing just finds a locked door.
      const open = isOpenAt(place, date, item.time);
      item.google_open_on_visit = open;
      item.google_opening_hours = place.regularOpeningHours?.weekdayDescriptions;
      item.google_minutes_until_close = minutesUntilClose(place, date, item.time) ?? undefined;

      const status = item.google_business_status;
      if (status === "closed_permanently" || status === "closed_temporarily") {
        reject(item);
      } else if (open === false) {
        // A real, well-rated venue that happens to be shut that day. Same
        // outcome as any other failed check - it does not appear - but the
        // repair stage that runs after this pass will put a different real
        // venue in the slot, so the day doesn't just lose a meal.
        reject(item);
      } else if (
        hasReliableRating(place) &&
        place.rating! < minRatingFor(item) &&
        !(item.type === "activity" && (place.userRatingCount ?? 0) >= LANDMARK_RATING_COUNT)
      ) {
        // Only reject on a rating solid enough to justify it - a bad
        // average over a handful of reviews isn't evidence the place is bad
        // - and never on rating alone for a landmark (see
        // LANDMARK_RATING_COUNT).
        reject(item);
      }
  }

  if (threw > 0) {
    console.error(
      `[worker] venue verification threw on ${threw}/${targets.length} venue(s) - those items ship ` +
        `unverified. This is a bug or an unexpected Places response, not a verdict on the venue.`
    );
  }

  if (unavailable > 0) {
    placesTrouble = {
      reason: lastReason,
      unavailable: unavailable + (placesTrouble?.unavailable ?? 0),
      total: targets.length + (placesTrouble?.total ?? 0),
    };
    // Loud on purpose. Silently shipping unverified venues is the right
    // call in the moment and the wrong thing to never find out about.
    console.warn(
      `[worker] Places was unavailable for ${unavailable}/${targets.length} venue(s) - ` +
        `those items ship unverified rather than being dropped`
    );
  }

  if (toRemove.size > 0) {
    for (const day of itinerary.days ?? []) {
      day.items = day.items.filter((item) => !toRemove.has(item));
    }
  }

  return itinerary;
}

/** The kind of place to search for, in Google's own words, for a meal
 * slot: breakfast is a café as often as a restaurant, and a dietary need
 * goes into the search so the first results already serve it. */
export function fallbackMealQuery(item: Pick<ItineraryItem, "title" | "time">, dietary: string[]): string {
  const diet = dietary
    .map((d) => d.toLowerCase())
    .find((d) => /vegan|vegetarian|halal|kosher|gluten/.test(d));
  const dietWord = diet
    ? /vegan/.test(diet)
      ? "vegan"
      : /vegetarian/.test(diet)
        ? "vegetarian"
        : /halal/.test(diet)
          ? "halal"
          : /kosher/.test(diet)
            ? "kosher"
            : "gluten free"
    : "";
  const hour = Number.parseInt((item.time ?? "").split(":")[0] ?? "", 10);
  const breakfast = /breakfast|закуска|brunch/i.test(item.title) || (Number.isFinite(hour) && hour < 11);
  return [dietWord, breakfast ? "breakfast cafe" : "restaurant"].filter(Boolean).join(" ");
}

/** Names a real restaurant for every meal that ended the run without one.
 *
 * The meals that reach here already lost twice: the model's own pick did
 * not pass verification, and the repair's replacement did not either -
 * usually in a small town, at an awkward hour, or with a dietary need,
 * where the model's memory of good places runs thin. Until now the line
 * shipped as just "Dinner", which is the one thing a traveller cannot act
 * on. Google knows what is actually there, so it is asked directly: one
 * search per meal, near where the meal is, and the first result that
 * clears every bar the verified venues clear (open then, operating,
 * rated at least MIN_RATING_MEAL on enough reviews, not already in the
 * trip, not across town) takes the slot. If none does, the line stays as
 * it was. No model call, all in parallel, so it adds about one Places
 * round trip to the run. */
export async function fillUnnamedMeals(
  itinerary: Itinerary,
  dietary: string[],
  options: { geoCache?: Map<string, Promise<GeoPoint | null>> } = {}
): Promise<number> {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) return 0;
  // Read defensively: this runs after the repairs, which write
  // model-made fields, and before the shape is re-established. A day that
  // is not an object or a venue_name that is not a string must be skipped,
  // not thrown on - a throw here would fail a fully generated trip.
  const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const days = (Array.isArray(itinerary.days) ? itinerary.days : []).filter(
    (day): day is typeof day => !!day && typeof day === "object" && Array.isArray(day.items)
  );
  const items = (day: (typeof days)[number]) =>
    day.items.filter((item): item is ItineraryItem => !!item && typeof item === "object");
  const targets = days.flatMap((day) =>
    items(day)
      .filter((item) => item.type === "meal" && !text(item.venue_name))
      .map((item) => ({ item, date: text(day.date) }))
  );
  if (targets.length === 0) return 0;

  const used = new Set(days.flatMap((day) => items(day).map((i) => text(i.venue_name)).filter(Boolean)).map(normalizeName));
  const geoCache = options.geoCache ?? new Map<string, Promise<GeoPoint | null>>();
  let filled = 0;

  await runWithLimit(targets, MAX_PARALLEL_PLACES, async ({ item, date }) => {
    try {
      const location = text(item.location);
      const bias = location ? await geocode(location, geoCache) : null;
      const res = await fetch(PLACES_SEARCH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": FIELD_MASK },
        body: JSON.stringify({
          textQuery: `${fallbackMealQuery(item, dietary)} ${location}`.trim(),
          maxResultCount: 10,
          ...(bias && { locationBias: { circle: { center: bias, radius: 5000 } } }),
        }),
        signal: AbortSignal.timeout(PLACES_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const data = (await res.json()) as PlacesApiResponse;
      const pick = (data.places ?? []).find((place) => {
        const name = place.displayName?.text;
        if (typeof name !== "string" || !name.trim() || used.has(normalizeName(name))) return false;
        if (place.businessStatus && place.businessStatus !== "OPERATIONAL") return false;
        if (!hasReliableRating(place) || place.rating! < MIN_RATING_MEAL) return false;
        if (bias && place.location && distanceKm(bias, place.location) > 10) return false;
        return isOpenAt(place, date, item.time) === true;
      });
      if (!pick?.displayName?.text) return;
      const name = pick.displayName.text.trim();
      // Taken at once, before the next await, so two meals searching the
      // same street cannot both land on the same place.
      used.add(normalizeName(name));
      item.venue_name = name;
      item.title = text(item.title) ? `${text(item.title)}: ${name}` : name;
      applyPlaceData(item, pick);
      item.google_open_on_visit = true;
      item.google_opening_hours = pick.regularOpeningHours?.weekdayDescriptions;
      item.google_minutes_until_close = minutesUntilClose(pick, date, item.time) ?? undefined;
      filled++;
    } catch (e) {
      // A failed search leaves the meal as it was; it never costs the trip.
      console.warn(`[worker] restaurant search for "${item.title}" failed:`, e instanceof Error ? e.message : String(e));
    }
  });
  return filled;
}
