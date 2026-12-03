// Yango (Yandex Delivery) Express API inteqrasiyası.
// Sənəd: https://yandex.com/support/delivery-profile/en/api/express/quickstart
// Token KODA YAZILMIR — YANGO_TOKEN env dəyişənindən oxunur (Railway-də qoyulmalıdır).
//
// HOST: Rusiyadan kənar (Yango) üçün `b2b.delivery.yango.tech`.
// Köhnə default `b2b.taxi.yandex.net` idi — o host cavab verir, amma bizim
// hesabımızda "Host is not allowed" qaytarırdı: o, Yandex-in Rusiya
// hesabları üçündür. Hər iki host eyni yolu (/b2b/cargo/integration/v2) və
// eyni cavab formatını işlədir, ona görə yalnız BASE dəyişdi.
// Lazım olsa YANGO_BASE_URL env dəyişəni ilə geri qaytarmaq olar.

const BASE = process.env.YANGO_BASE_URL || 'https://b2b.delivery.yango.tech';
const PATH = '/b2b/cargo/integration/v2';
const TOKEN = process.env.YANGO_TOKEN || '';
const LANG = process.env.YANGO_LANG || 'en';

export function isYangoConfigured(): boolean {
  return !!TOKEN;
}

// Yango yük limiti (kq). Bundan ağır sifarişlər Yango ilə göndərilə bilməz.
// Əvvəl 50 kq idi (yalnız minik maşını). İndi yük maşını (cargo) da seçilə
// bildiyi üçün tavan ən böyük yük kuzovunun (L) limitidir.
export const YANGO_MAX_WEIGHT_KG = Number(process.env.YANGO_MAX_WEIGHT_KG || 1400);

// Claim-in "ölü" (bir daha hərəkət etməyəcək) statusları. Belə sifariş üçün
// yeni claim yaradıla bilər — satıcı kuryeri yenidən çağıra bilsin.
//
// Bu siyahı ROUTE-da deyil, BURADA saxlanılır: həm yango, həm cart marşrutu
// "çatdırılma dağıldımı?" sualını verir və iki nüsxə saxlamaq təhlükəlidir.
export const YANGO_DEAD = [
  'cancelled', 'cancelled_by_taxi', 'cancelled_with_payment', 'cancelled_with_items_on_hands',
  'failed', 'estimating_failed', 'performer_not_found', 'returned', 'returned_finish',
];

/** Çatdırılma bitib/dağılıbmı — kuryer bir daha hərəkət etməyəcək. */
export function yangoDead(status?: string | null): boolean {
  return YANGO_DEAD.includes(String(status || ''));
}

// TARİF SİNFİ — qiymətə ƏN ÇOX TƏSİR EDƏN parametr.
//
// Əvvəl hər yerdə sabit `express` yazılırdı. `express` sürətli/prioritet
// tarifdir və `courier`-dən xeyli bahadır: eyni məsafə üçün bir neçə dəfə
// fərq çıxa bilər. Adi mağaza çatdırılması üçün düzgün sinif `courier`-dir.
//
// Dəyişdirmək üçün Railway-də YANGO_TAXI_CLASS qoyun (courier | express | cargo).
// Hansının nə qiymət verdiyini admin → "Yango tarifləri" ekranından
// CANLI müqayisə etmək olar — təxmin etməyə ehtiyac yoxdur.
export const YANGO_TAXI_CLASS = process.env.YANGO_TAXI_CLASS || 'courier';

/* ── ÇATDIRILMA NÖVÜ (alıcı seçir) ────────────────────────────────────────
   Yango Express API nəqliyyatı YALNIZ `taxi_class` ilə ayırır. Bizim hesabda
   Bakı üçün `/tariffs` üç sinif qaytarır (canlı yoxlanılıb):
     courier — «kiçik əşya və sənədlər»: piyada / velosiped / moto / maşınlı
               kuryer. Hansının gələcəyini YANGO ÖZÜ təyin edir — API-də
               piyada/velo/moto üçün ayrıca parametr YOXDUR.
     express — minik maşını («baqaja sığan hər şey»).
     cargo   — yük maşını; `cargo_type` MƏCBURİdir: van (S) / lcv_m (M) / lcv_l (L).
   Çəki limitləri Yango sənədindəndir (claims/create → items.weight).
   `check-price` çəkini YOXLAMIR (30 kq üçün də courier qiyməti qaytarır),
   ona görə limiti BİZ tətbiq edirik — əks halda kuryer yerində imtina edər.
   Ölçü (uzunluq/en/hündürlük) elanlarda saxlanılmır, yalnız çəki yoxlanır. */
export type YangoClass = 'courier' | 'express' | 'cargo';
export const YANGO_CLASSES: YangoClass[] = ['courier', 'express', 'cargo'];
export const YANGO_CLASS_MAX_KG: Record<YangoClass, number> = { courier: 10, express: 20, cargo: 1400 };
const CARGO_TYPES: { type: 'van' | 'lcv_m' | 'lcv_l'; maxKg: number }[] = [
  { type: 'van', maxKg: 300 }, { type: 'lcv_m', maxKg: 700 }, { type: 'lcv_l', maxKg: 1400 },
];

export function normYangoClass(v: unknown): YangoClass | null {
  const s = String(v || '').toLowerCase();
  return (YANGO_CLASSES as string[]).includes(s) ? (s as YangoClass) : null;
}

/** Çəkiyə uyğun ən kiçik yük kuzovu. */
export function cargoTypeFor(weightKg: number) {
  return (CARGO_TYPES.find((c) => weightKg <= c.maxKg) || CARGO_TYPES[CARGO_TYPES.length - 1]).type;
}

/** Bu çəki üçün mümkün növlər. Çəki bilinmirsə (0) hamısı mümkündür. */
export function eligibleYangoClasses(weightKg: number): YangoClass[] {
  return YANGO_CLASSES.filter((c) => weightKg <= YANGO_CLASS_MAX_KG[c]);
}

/** Yango-ya gedən `requirements` / `client_requirements` obyekti. */
export function yangoRequirements(cls: YangoClass, weightKg: number): Record<string, unknown> {
  return cls === 'cargo' ? { taxi_class: 'cargo', cargo_type: cargoTypeFor(weightKg) } : { taxi_class: cls };
}

// KURYER HEÇ BİR NÖQTƏDƏ KOD İSTƏMİR (skip_confirmation: true).
//
// Yango claim-in hər nöqtəsində (götürmə, təhvil, geri qaytarma) default
// olaraq təsdiq kodu tələb edir. Götürmə kodunu API ilə verir, amma təhvil
// kodunu VERMİR (`claims/confirmation_code` → `not_found`) və Azərbaycanda
// alıcıya SMS də gəlmir. Nəticə: sifariş #87 kuryer kod ala bilmədiyi üçün
// ödənişli ləğv oldu, #88-də kuryer qapıda ilişib qaldı — nə təhvil vermək,
// nə ləğv etmək olurdu (cancel_state: unavailable).
//
// Sahibin qərarı: kod xüsusiyyəti TAMAMİLƏ ləğv edilib. Hər üç nöqtədə kod
// söndürülür. Geri qaytarma nöqtəsi də AÇIQ verilir: onu Yango özü əlavə
// edəndə kodu açıq qalırdı — alıcı malı qəbul etməsə kuryer mağazada eyni
// problemə düşərdi.

// [longitude, latitude] — Yango koordinatları belə gözləyir.
export type Geo = [number, number];

export interface YangoContact {
  name: string;
  phone: string; // +994... (E.164)
}

/* ── TELEFON NÖMRƏSİ → E.164 ──────────────────────────────────────────────
   Yango nömrəni CİDDİ E.164 formatında gözləyir: «+» və ardınca yalnız
   rəqəmlər. Bizdə isə nömrə müxtəlif formalarda saxlanılır/daxil edilir:
     "+994 50 000 00 00"  (qeydiyyatda boşluqlara icazə verilir)
     "050 123 45 67"      (səbətdə istifadəçi belə yazır)
     "0501234567" · "501234567" · "00994501234567"
   Boşluqlu və ya ölkə kodsuz nömrə göndəriləndə Yango `Invalid number length`
   qaytarır və kuryer ÜMUMİYYƏTLƏ çağırılmır — sifariş ilişib qalır.
   Ona görə nömrə Yango-ya getməzdən əvvəl burada normallaşdırılır. */
const DEFAULT_CC = process.env.DEFAULT_COUNTRY_CODE || '994'; // Azərbaycan
const AZ_LOCAL_LEN = 9;                                        // 50 123 45 67 → 9 rəqəm

export function toE164(raw: string | null | undefined): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;

  const hadPlus = s.startsWith('+');
  let d = s.replace(/\D/g, '');            // boşluq, tire, mötərizə — hamısı atılır
  if (!d) return null;

  if (!hadPlus) {
    if (d.startsWith('00')) d = d.slice(2);                       // 00994… → 994…
    else if (d.startsWith('0') && d.length === AZ_LOCAL_LEN + 1) d = DEFAULT_CC + d.slice(1); // 0XXXXXXXXX
    else if (d.length === AZ_LOCAL_LEN) d = DEFAULT_CC + d;       // XXXXXXXXX
  }

  // E.164: ölkə kodu ilə birlikdə 8–15 rəqəm.
  if (d.length < 8 || d.length > 15) return null;
  return '+' + d;
}
export interface YangoPoint {
  fullname: string;
  coordinates: Geo;
  contact: YangoContact;
}
export interface YangoItem {
  title: string;
  quantity: number;
  costValue: string; // "12.50"
  costCurrency: string; // "AZN"
  weightKg?: number;
}

async function yreq<T = any>(
  endpoint: string,
  opts: { method?: 'POST' | 'GET'; query?: Record<string, string>; body?: any } = {}
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  if (!TOKEN) return { ok: false, status: 0, data: null, error: 'YANGO_TOKEN qurulmayıb' };
  const method = opts.method || 'POST';
  const qs = opts.query ? '?' + new URLSearchParams(opts.query).toString() : '';
  const url = `${BASE}${PATH}${endpoint}${qs}`;
  // Timeout — Yango cavab verməzsə sorğu asılıb qalmasın (əks halda Railway 502 verir).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        'Accept-Language': LANG,
      },
      body: method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const msg = data?.message || data?.code || `Yango xətası (HTTP ${res.status})`;
      return { ok: false, status: res.status, data, error: msg };
    }
    return { ok: true, status: res.status, data };
  } catch (e: any) {
    const error = e?.name === 'AbortError' ? 'Yango cavab vermədi (vaxt bitdi, 15s)' : (e?.message || 'Yango şəbəkə xətası');
    return { ok: false, status: 0, data: null, error };
  } finally {
    clearTimeout(timer);
  }
}

// Qiymət təxmini (claim yaratmadan). "check-price" — Rusiyadan kənar ölkələr üçün.
export async function checkPrice(params: {
  source: Geo; destination: Geo; weightKg?: number; taxiClass?: string;
  /** Alıcının seçdiyi növ — verilərsə `taxiClass`-dan üstündür (cargo_type da əlavə olunur). */
  yangoClass?: YangoClass | null;
}) {
  const body = {
    route_points: [
      { id: 1, coordinates: params.source, fullname: 'source' },
      { id: 2, coordinates: params.destination, fullname: 'destination' },
    ],
    items: [
      { size: { length: 0.2, width: 0.2, height: 0.2 }, weight: params.weightKg || 1, quantity: 1, pickup_point: 1, dropoff_point: 2 },
    ],
    requirements: params.yangoClass
      ? yangoRequirements(params.yangoClass, params.weightKg || 1)
      : { taxi_class: params.taxiClass || YANGO_TAXI_CLASS },
  };
  return yreq('/check-price', { body });
}

export interface YangoOption { key: YangoClass; fee: number; currency: string; eta: number | null; cargoType?: string }

/** Çəkiyə uyğun BÜTÜN növlərin qiyməti (paralel check-price), ucuzdan bahaya.
    Yango qiymət vermədiyi növ (zonada yoxdur və s.) siyahıya düşmür. */
export async function quoteYangoOptions(params: { source: Geo; destination: Geo; weightKg?: number }): Promise<{ options: YangoOption[]; error?: string }> {
  const w = params.weightKg || 0;
  const classes = eligibleYangoClasses(w);
  if (!classes.length) return { options: [], error: `Çəki ${w} kq — Yango limiti ${YANGO_MAX_WEIGHT_KG} kq` };
  const rs = await Promise.all(classes.map((c) => checkPrice({ ...params, yangoClass: c }).catch(() => null)));
  const options: YangoOption[] = [];
  let error: string | undefined;
  rs.forEach((r, i) => {
    const fee = r?.ok && r.data?.price ? parseFloat(String(r.data.price)) : NaN;
    if (!Number.isFinite(fee) || fee <= 0) { error = error || r?.error; return; }
    const key = classes[i];
    options.push({
      key, fee: Math.round(fee * 100) / 100, currency: r!.data.currency_rules?.code || 'AZN',
      eta: typeof r!.data.eta === 'number' ? Math.round(r!.data.eta) : null,
      ...(key === 'cargo' ? { cargoType: cargoTypeFor(w || 1) } : {}),
    });
  });
  options.sort((a, b) => a.fee - b.fee);
  return { options, error: options.length ? undefined : error };
}

/** Sifariş üçün növ + haqq: alıcının seçimi uyğundursa o, yoxsa ən ucuz uyğun növ. */
export async function pickYangoQuote(params: { source: Geo; destination: Geo; weightKg?: number; preferred?: YangoClass | null }): Promise<{ key: YangoClass; fee: number } | null> {
  const w = params.weightKg || 0;
  if (params.preferred && eligibleYangoClasses(w).includes(params.preferred)) {
    const r = await checkPrice({ ...params, yangoClass: params.preferred }).catch(() => null);
    const fee = r?.ok && r.data?.price ? parseFloat(String(r.data.price)) : NaN;
    if (Number.isFinite(fee) && fee > 0) return { key: params.preferred, fee };
  }
  const { options } = await quoteYangoOptions(params);
  return options[0] ? { key: options[0].key, fee: options[0].fee } : null;
}

// Claim (sifariş) yarat.
export async function createClaim(params: {
  requestId: string;
  source: YangoPoint;
  destination: YangoPoint;
  items: YangoItem[];
  emergencyContact: YangoContact;
  taxiClass?: string;
  /** Alıcının seçdiyi növdən qurulmuş tələblər (yangoRequirements) — verilərsə üstündür. */
  requirements?: Record<string, unknown>;
  comment?: string;
}) {
  const body: any = {
    route_points: [
      {
        point_id: 1, visit_order: 1, type: 'source',
        address: { fullname: params.source.fullname, coordinates: params.source.coordinates },
        contact: params.source.contact,
        skip_confirmation: true,   // satıcıdan kod istənilmir
      },
      {
        point_id: 2, visit_order: 2, type: 'destination',
        address: { fullname: params.destination.fullname, coordinates: params.destination.coordinates },
        contact: params.destination.contact,
        skip_confirmation: true,   // alıcıdan kod istənilmir
      },
      {
        // Alıcı qəbul etməsə mal bura (mağazaya) qayıdır — burada da kod yoxdur.
        point_id: 3, visit_order: 3, type: 'return',
        address: { fullname: params.source.fullname, coordinates: params.source.coordinates },
        contact: params.source.contact,
        skip_confirmation: true,
      },
    ],
    items: params.items.map((it) => ({
      title: it.title,
      quantity: it.quantity,
      cost_value: it.costValue,
      cost_currency: it.costCurrency,
      weight: it.weightKg || 1,
      pickup_point: 1,
      droppof_point: 2, // Yango API-də sahə adı belə yazılıb (sic)
    })),
    client_requirements: params.requirements || { taxi_class: params.taxiClass || YANGO_TAXI_CLASS },
    emergency_contact: params.emergencyContact,
  };
  if (params.comment) body.comment = params.comment;
  return yreq('/claims/create', { query: { request_id: params.requestId }, body });
}

// Claim-i təsdiqlə (kuryer axtarışını başladır).
export async function acceptClaim(claimId: string, version: number) {
  return yreq('/claims/accept', { query: { claim_id: claimId }, body: { version } });
}

// Claim statusu + kuryer/marşrut məlumatı.
export async function getClaimInfo(claimId: string) {
  return yreq('/claims/info', { query: { claim_id: claimId } });
}

// Kuryerin canlı GPS mövqeyi (lat/lon/timestamp/speed/direction).
export async function getPerformerPosition(claimId: string) {
  return yreq('/claims/performer-position', { method: 'GET', query: { claim_id: claimId } });
}

// Ləğv şərtləri — pulsuz mümkündürmü?
export async function getCancelInfo(claimId: string) {
  return yreq('/claims/cancel-info', { query: { claim_id: claimId } });
}

// Claim-i ləğv et (cancel_state: 'free' | 'paid').
export async function cancelClaim(claimId: string, version: number, cancelState: 'free' | 'paid' = 'free') {
  return yreq('/claims/cancel', { query: { claim_id: claimId }, body: { version, cancel_state: cancelState } });
}

// Wolt-tipli izləmə linki — alıcı bu linkdən kuryeri canlı izləyir (destination nöqtəsi).
export async function getTrackingLinks(claimId: string) {
  return yreq('/claims/tracking-links', { method: 'GET', query: { claim_id: claimId } });
}

// Nöqtələr üzrə ETA (çatma vaxtı) + kuryer mövqeyi.
export async function getPointsEta(claimId: string) {
  return yreq('/claims/points-eta', { query: { claim_id: claimId } });
}

// Kuryerə zəng — müvəqqəti proksi nömrə qaytarır (phone + ext + ttl_seconds).
// point_id verilməzsə default (destination/təhvil nöqtəsi) götürülür.
export async function getDriverPhone(claimId: string, pointId?: number) {
  const body: any = { claim_id: claimId };
  if (pointId != null) body.point_id = pointId;
  return yreq('/driver-voiceforwarding', { body });
}

// Təsdiq kodu funksiyaları SİLİNİB — kod xüsusiyyəti ləğv edilib
// (yuxarıdakı «KURYER HEÇ BİR NÖQTƏDƏ KOD İSTƏMİR» izahına bax).

// Yango statusunu bizim OrderStatus-a uyğunlaşdır (avtomatik sinxron üçün).
export function mapYangoStatus(yango: string): 'CONFIRMED' | 'SHIPPED' | 'DELIVERED' | 'CANCELLED' | null {
  switch (yango) {
    case 'performer_found':
    case 'performer_draft':
    case 'pickup_arrived':
    case 'ready_for_pickup_confirmation':
      return 'CONFIRMED';
    case 'pickuped':
    case 'delivery_arrived':
    case 'ready_for_delivery_confirmation':
      return 'SHIPPED';
    case 'delivered':
    case 'delivered_finish':
      return 'DELIVERED';
    case 'cancelled':
    case 'cancelled_by_taxi':
    case 'cancelled_with_payment':
    case 'failed':
      return 'CANCELLED';
    default:
      return null;
  }
}
