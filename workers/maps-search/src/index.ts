/**
 * BiteMap Maps search proxy (Cloudflare Worker).
 *
 * Two Google services behind one key (MAPS_API_KEY must have both APIs
 * enabled in the same Google Cloud project):
 * - Places API (New) `places:searchText` + `places/{id}` for STRUCTURED
 *   place data (displayName / formattedAddress / location). This is what a
 *   restaurant card needs.
 * - Maps Experience agent tools Resolution API `resolveMapsUrls` (billed
 *   under Places API Text Search Essentials (IDs Only): no charge) to turn
 *   a Google Maps share link into a place ID.
 *
 * Why not the Maps MCP / agent-tools `search_places` for the search itself?
 * Its response is an AI summary + place IDs + coordinates + Maps links.
 * PlaceView has no displayName / formattedAddress, so parsing restaurant
 * names out of the summary would be fragile guesswork. The MCP server stays
 * useful for the developer's coding agent, not for the app at runtime.
 *
 * Pattern copied from workers/gemini-ocr: Origin check, Firebase ID token
 * verification, per-user rate limit. The API key never leaves this Worker.
 */

interface Env {
  APP_ORIGIN: string;
  MAPS_API_KEY: string;
  FIREBASE_API_KEY: string;
  /** Optional: add the [[ratelimits]] binding in wrangler.toml to enable it. */
  MAPS_LIMITER?: { limit: (options: { key: string }) => Promise<{ success: boolean }> };
}

interface WorkerPlace {
  placeId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  googleMapsUrl: string;
  priceLevel: '$' | '$$' | '$$$' | '$$$$';
  /** Structured address parts (admin area / locality) so the app can derive
   * the prefecture/city without guessing from the romaji formattedAddress. */
  addressComponents?: Array<{ longText: string; shortText: string; types: string[] }>;
}

const SEARCH_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.location,places.googleMapsUri,places.priceLevel,places.addressComponents';
const DETAILS_FIELD_MASK =
  'id,displayName,formattedAddress,location,googleMapsUri,priceLevel,addressComponents';

function json(data: unknown, status = 200, origin?: string): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(origin
        ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            Vary: 'Origin',
          }
        : {}),
    },
  });
}

async function verifyFirebaseToken(token: string, apiKey: string): Promise<string | null> {
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    },
  );
  if (!response.ok) return null;
  const payload = (await response.json()) as { users?: Array<{ localId?: string }> };
  return payload.users?.[0]?.localId || null;
}

function mapPriceLevel(value: unknown): '$' | '$$' | '$$$' | '$$$$' {
  switch (value) {
    case 'PRICE_LEVEL_MODERATE':
      return '$$';
    case 'PRICE_LEVEL_EXPENSIVE':
      return '$$$';
    case 'PRICE_LEVEL_VERY_EXPENSIVE':
      return '$$$$';
    default:
      return '$';
  }
}

/** Places API (New) place object -> the minimal shape the app needs. */
function toWorkerPlace(place: Record<string, unknown>): WorkerPlace | null {
  const id = typeof place.id === 'string' ? place.id : '';
  const name = (place.displayName as { text?: unknown } | undefined)?.text;
  const address = typeof place.formattedAddress === 'string' ? place.formattedAddress : '';
  const location = place.location as { latitude?: unknown; longitude?: unknown } | undefined;
  const lat = typeof location?.latitude === 'number' ? location.latitude : Number.NaN;
  const lng = typeof location?.longitude === 'number' ? location.longitude : Number.NaN;
  if (!id || typeof name !== 'string' || !name || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  const googleMapsUrl =
    typeof place.googleMapsUri === 'string' && place.googleMapsUri
      ? place.googleMapsUri
      : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}&query_place_id=${encodeURIComponent(id)}`;
  const addressComponents = Array.isArray(place.addressComponents)
    ? (place.addressComponents as Array<Record<string, unknown>>)
        .map((c) => ({
          longText: typeof c.longText === 'string' ? c.longText : '',
          shortText: typeof c.shortText === 'string' ? c.shortText : '',
          types: Array.isArray(c.types)
            ? c.types.filter((t): t is string => typeof t === 'string')
            : [],
        }))
        .filter((c) => c.longText || c.shortText)
    : [];
  return {
    placeId: id,
    name,
    address,
    lat,
    lng,
    googleMapsUrl,
    priceLevel: mapPriceLevel(place.priceLevel),
    ...(addressComponents.length > 0 ? { addressComponents } : {}),
  };
}

async function googleFetch(
  env: Env,
  url: string,
  body: Record<string, unknown>,
  fieldMask?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': env.MAPS_API_KEY,
  };
  if (fieldMask) headers['X-Goog-FieldMask'] = fieldMask;
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

async function handleSearch(
  env: Env,
  body: Record<string, unknown>,
): Promise<{ places: WorkerPlace[] }> {
  const textQuery = typeof body.textQuery === 'string' ? body.textQuery.trim().slice(0, 200) : '';
  if (!textQuery) throw new Error('Missing textQuery');
  const languageCode =
    body.languageCode === 'ja' || body.languageCode === 'en' ? body.languageCode : 'zh-TW';
  const request: Record<string, unknown> = { textQuery, languageCode, pageSize: 5 };
  const lat = typeof body.lat === 'number' ? body.lat : Number.NaN;
  const lng = typeof body.lng === 'number' ? body.lng : Number.NaN;
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    request.locationBias = {
      circle: { center: { latitude: lat, longitude: lng }, radius: 25000 },
    };
  }
  const res = await googleFetch(
    env,
    'https://places.googleapis.com/v1/places:searchText',
    request,
    SEARCH_FIELD_MASK,
  );
  if (!res.ok) {
    console.warn('Places searchText failed', { status: res.status });
    throw new Error(`Places search failed: ${res.status}`);
  }
  const data = (await res.json()) as { places?: Array<Record<string, unknown>> };
  const places = (Array.isArray(data.places) ? data.places : [])
    .map(toWorkerPlace)
    .filter((p): p is WorkerPlace => p !== null);
  return { places };
}

async function handleResolve(
  env: Env,
  body: Record<string, unknown>,
): Promise<{ place: WorkerPlace | null }> {
  const url = typeof body.url === 'string' ? body.url.trim().slice(0, 2000) : '';
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    throw new Error('Missing url');
  }
  // Resolution API is free (IDs Only SKU). Response: entities[].place = "places/<id>".
  const res = await googleFetch(env, 'https://mapstools.googleapis.com/v1:resolveMapsUrls', {
    urls: [url],
  });
  if (!res.ok) {
    console.warn('resolveMapsUrls failed', { status: res.status });
    throw new Error(`Resolve failed: ${res.status}`);
  }
  const data = (await res.json()) as {
    entities?: Array<{ place?: string }>;
  };
  const resource = Array.isArray(data.entities) ? data.entities[0]?.place : undefined;
  const placeId =
    typeof resource === 'string' && resource.startsWith('places/')
      ? resource.slice('places/'.length)
      : '';
  if (!placeId) return { place: null };

  const details = await fetch(
    `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?fields=${encodeURIComponent(DETAILS_FIELD_MASK)}`,
    {
      headers: { 'X-Goog-Api-Key': env.MAPS_API_KEY },
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!details.ok) {
    console.warn('Places details failed', { status: details.status });
    throw new Error(`Details failed: ${details.status}`);
  }
  const place = (await details.json()) as Record<string, unknown>;
  return { place: toWorkerPlace(place) };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin');
    if (request.method === 'OPTIONS') {
      return origin === env.APP_ORIGIN ? json({}, 200, origin) : json({ error: 'Forbidden origin' }, 403);
    }
    if (origin !== env.APP_ORIGIN) return json({ error: 'Forbidden origin' }, 403);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, origin);

    const authorization = request.headers.get('Authorization') || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const userId = token ? await verifyFirebaseToken(token, env.FIREBASE_API_KEY) : null;
    if (!userId) return json({ error: 'Sign-in required' }, 401, origin);
    if (env.MAPS_LIMITER) {
      const rate = await env.MAPS_LIMITER.limit({ key: userId });
      if (!rate.success) return json({ error: 'Rate limit reached; try again in a minute' }, 429, origin);
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: 'Invalid request' }, 400, origin);
    }

    const url = new URL(request.url);
    try {
      if (url.pathname.endsWith('/search')) {
        return json(await handleSearch(env, body), 200, origin);
      }
      if (url.pathname.endsWith('/resolve')) {
        return json(await handleResolve(env, body), 200, origin);
      }
      return json({ error: 'Unknown endpoint' }, 404, origin);
    } catch (error) {
      // Never include the API key, request data, or upstream bodies in logs.
      console.warn('Maps worker failed', { path: url.pathname, error: String(error) });
      return json({ error: 'Maps service is temporarily unavailable' }, 503, origin);
    }
  },
};
