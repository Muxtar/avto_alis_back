// Google Places API (New) — saytda qeydiyyatı OLMAYAN obyektlərin axtarışı.
//
// Xərc qoruması:
//  • yalnız lazım olan sahələr istənilir (ad, ünvan, koordinat, növ, xəritə linki) —
//    telefon / sayt / rəy İSTƏNİLMİR: həm bahalı tarifdir, həm də saytda heç kim
//    nömrə görmür;
//  • gündəlik sorğu həddi (GOOGLE_PLACES_DAILY_LIMIT, susmaya görə 150 ≈ ayda 4500);
//  • eyni sorğu qısa müddət yaddaşdan cavablanır.
// Google şərtlərinə görə nəticələr bazaya YAZILMIR — yalnız cavabda göstərilir.

const ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';
const FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.location',
  'places.primaryTypeDisplayName', 'places.googleMapsUri',
].join(',');

// Azərbaycanın sərhəd düzbucaqlısı — koordinat verilməyəndə axtarış ölkə daxilində qalır.
const AZ_BOX = {
  low: { latitude: 38.39, longitude: 44.76 },
  high: { latitude: 41.91, longitude: 50.63 },
};

const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 300;

export interface PlaceResult {
  placeId: string;
  name: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  type: string | null;
  mapsUrl: string | null;
}

export interface PlaceSearch {
  ok: boolean;
  reason?: 'disabled' | 'limit' | 'error';
  places: PlaceResult[];
}

const cache = new Map<string, { at: number; places: PlaceResult[] }>();
let dayKey = '';
let dayCount = 0;

export function placesEnabled(): boolean {
  return !!process.env.GOOGLE_PLACES_API_KEY;
}

function dailyLimit(): number {
  const n = parseInt(String(process.env.GOOGLE_PLACES_DAILY_LIMIT || ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : 150;
}

function takeQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) { dayKey = today; dayCount = 0; }
  if (dayCount >= dailyLimit()) return false;
  dayCount += 1;
  return true;
}

export async function searchPlaces(
  query: string,
  near?: { latitude: number; longitude: number } | null,
  limit = 8,
): Promise<PlaceSearch> {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return { ok: false, reason: 'disabled', places: [] };
  const q = query.trim().slice(0, 120);
  if (q.length < 2) return { ok: true, places: [] };
  const size = Math.min(Math.max(limit, 1), 10);

  // Koordinat ~1 km dəqiqliyə yuvarlaqlaşdırılır ki, yaxın sorğular eyni yaddaş açarına düşsün.
  const nearKey = near ? `${near.latitude.toFixed(2)},${near.longitude.toFixed(2)}` : '';
  const cacheKey = `${q.toLowerCase()}|${nearKey}|${size}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ok: true, places: hit.places };

  if (!takeQuota()) return { ok: false, reason: 'limit', places: [] };

  const body: Record<string, unknown> = {
    textQuery: q,
    languageCode: 'az',
    regionCode: 'AZ',
    pageSize: size,
  };
  if (near) {
    body.locationBias = { circle: { center: near, radius: 15000 } };
  } else {
    body.locationRestriction = { rectangle: AZ_BOX };
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': FIELDS },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const data: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error('[googlePlaces]', r.status, data?.error?.status, data?.error?.message);
      return { ok: false, reason: 'error', places: [] };
    }
    const places: PlaceResult[] = (Array.isArray(data?.places) ? data.places : [])
      .filter((p: any) => p?.id && p?.displayName?.text)
      .map((p: any) => ({
        placeId: String(p.id),
        name: String(p.displayName.text),
        address: p.formattedAddress ? String(p.formattedAddress) : null,
        latitude: typeof p.location?.latitude === 'number' ? p.location.latitude : null,
        longitude: typeof p.location?.longitude === 'number' ? p.location.longitude : null,
        type: p.primaryTypeDisplayName?.text ? String(p.primaryTypeDisplayName.text) : null,
        mapsUrl: p.googleMapsUri ? String(p.googleMapsUri) : null,
      }));
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, { at: Date.now(), places });
    return { ok: true, places };
  } catch (e: any) {
    console.error('[googlePlaces]', e?.message);
    return { ok: false, reason: 'error', places: [] };
  }
}

export const isPlaceId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{10,255}$/.test(v);

export interface PlaceInfo { name: string | null; address: string | null; phone: string | null; website: string | null; mapsUrl: string | null; }

/**
 * Obyekt haqqında Google-dakı məlumat (telefon, ünvan, sayt) — YALNIZ admin üçün, sorğu anında.
 * Bahalı tarifdir; cavab bazaya yazılmır və alıcıya heç vaxt göstərilmir.
 */
export async function placeInfo(placeId: string): Promise<{ ok: boolean; info: PlaceInfo | null; reason?: 'disabled' | 'limit' | 'error' }> {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return { ok: false, info: null, reason: 'disabled' };
  if (!isPlaceId(placeId)) return { ok: false, info: null, reason: 'error' };
  if (!takeQuota()) return { ok: false, info: null, reason: 'limit' };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=az`, {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'displayName,formattedAddress,internationalPhoneNumber,nationalPhoneNumber,websiteUri,googleMapsUri' },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const data: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error('[googlePlaces] info', r.status, data?.error?.status, data?.error?.message);
      return { ok: false, info: null, reason: 'error' };
    }
    return {
      ok: true,
      info: {
        name: data?.displayName?.text ? String(data.displayName.text) : null,
        address: data?.formattedAddress ? String(data.formattedAddress) : null,
        phone: data?.internationalPhoneNumber || data?.nationalPhoneNumber || null,
        website: data?.websiteUri ? String(data.websiteUri) : null,
        mapsUrl: data?.googleMapsUri ? String(data.googleMapsUri) : null,
      },
    };
  } catch (e: any) {
    console.error('[googlePlaces] info', e?.message);
    return { ok: false, info: null, reason: 'error' };
  }
}

/** Obyektin telefon nömrəsi (SMS göndərişi üçün). */
export async function placePhone(placeId: string): Promise<{ ok: boolean; phone: string | null; reason?: 'disabled' | 'limit' | 'error' }> {
  const r = await placeInfo(placeId);
  return { ok: r.ok, phone: r.info?.phone ?? null, reason: r.reason };
}
