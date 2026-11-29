// Tavily İNDEKSİ ilə elan axtarışı — prod server tap.az / turbo.az / lalafo.az-a
// birbaşa çata bilməyəndə (Cloudflare bütün server IP-lərinə 403 qaytarır, bax
// yaddaş: az-sites-cloudflare-block) əsas mənbə budur.
//
// Tavily həmin saytları öz indeksindən qaytarır: konkret elan linki, başlıq
// (turbo.az: "... qiyməti 240 000 AZN", tap.az: "...: 850 AZN — Bakı") və səhifə
// mətni (şəkil linkləri ilə). Server səhifəni özü aça bilmədiyi üçün qiymət
// İNDEKSDƏNDİR — saytdakı cari qiymətdən fərqlənə bilər; nəticədə bu
// `priceFromIndex: true` ilə işarələnir və kartda istifadəçiyə deyilir.

import type { WebResult } from './webSearchAI';
import { queryTokens, matchesQuery, refineRelevance, fetchProductPage, type CarQuery } from './shopScrapers';
import { SOURCES, SEARCH_PAGES, type SearchScope } from './webSources';

const TAVILY_URL = 'https://api.tavily.com/search';

interface TavilyRow { url: string; title?: string; content?: string; raw_content?: string | null }

async function tavily(query: string, domains: string[], maxResults = 20): Promise<TavilyRow[] | { error: string }> {
  try {
    const resp = await fetch(TAVILY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
      body: JSON.stringify({
        query,
        search_depth: 'basic',
        max_results: maxResults,
        include_domains: domains,
        include_raw_content: 'markdown',   // şəkil linki və qiymət üçün (kredit dəyişmir)
        include_answer: false,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      console.error('[tavilyListings] HTTP', resp.status, t.slice(0, 200));
      return { error: resp.status === 401 || resp.status === 403 ? 'Axtarış açarı etibarsızdır.'
        : resp.status === 429 ? 'Axtarış limiti doldu, bir azdan yenidən cəhd edin.'
        : 'İnternet axtarışı alınmadı. Yenidən cəhd edin.' };
    }
    const j: any = await resp.json();
    return Array.isArray(j?.results) ? j.results : [];
  } catch (e: any) {
    console.error('[tavilyListings] xəta:', e?.name, e?.message);
    return { error: 'İnternet axtarışı alınmadı. Yenidən cəhd edin.' };
  }
}

// ── Başlıq / qiymət / şəkil ─────────────────────────────────────────────────
const NUM = String.raw`\d{1,3}(?:[  .,]\d{3})+|\d+(?:[.,]\d{1,2})?`;
function parseNum(s: string): number | null {
  let t = s.replace(/[\s ]/g, '');
  // "3,120" / "12.500" / "1,250,000" — minlik ayırıcı; "1799.99" / "12,5" — onluq.
  t = /^\d{1,3}([.,]\d{3})+$/.test(t) ? t.replace(/[.,]/g, '') : t.replace(',', '.');
  const n = parseFloat(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function curOf(sym: string): string {
  const s = sym.toUpperCase();
  if (s === '$' || s === 'USD') return 'USD';
  if (s === '€' || s === 'EUR') return 'EUR';
  return 'AZN';
}

// Qiymət əvvəlcə BAŞLIQDAN (sayt özü yazır), sonra mətnin ilk sətrindən.
// Mətnin qalanında başqa elanların qiymətləri və "bərpa - 30 AZN" kimi xidmət
// qiymətləri olur — onlara toxunmuruq.
function extractPrice(title: string, content: string): { price: number | null; currency: string } {
  const sources = [title, (content || '').split('\n').find((l) => l.trim()) || ''];
  for (const src of sources) {
    const m = src.match(new RegExp(`(?:qiym[əe]ti|цена|:|—)\\s*(${NUM})\\s*(AZN|₼|\\$|USD|€|EUR)`, 'i'))
      || (src === sources[1] ? src.match(new RegExp(`^\\s*(${NUM})\\s*(AZN|₼|\\$|USD|€|EUR)\\s*$`, 'i')) : null);
    if (m) {
      const price = parseNum(m[1]);
      if (price != null) return { price, currency: curOf(m[2]) };
    }
  }
  return { price: null, currency: 'AZN' };
}

// "BMW X5, 3.0 L, 2026 il, yeni Bakı almaq - qiyməti 240 000 AZN - Turbo.Az" → "BMW X5, 3.0 L, 2026 il, yeni"
// '"BMW X5 G05" air kit: 850 AZN — Bakı, Azərbaycan - Tap.Az' → '"BMW X5 G05" air kit'
function cleanTitle(t: string): string {
  return t
    .replace(/\s*-\s*(Turbo\.Az|Tap\.Az|lalafo\.az|Lalafo|AutoNet)\s*$/i, '')
    .replace(/\s+(Bakı|Baku|Sumqayıt|Gəncə|[A-ZÇƏĞİÖŞÜ][a-zçəğıöşü]+)\s+almaq\s*-\s*qiym[əe]ti.*$/i, '')
    .replace(/\s*-\s*qiym[əe]ti.*$/i, '')
    .replace(new RegExp(`:\\s*(?:${NUM})\\s*(?:AZN|₼|\\$|USD|€|EUR).*$`, 'i'), '')
    .replace(/\s*—\s*[^—]*$/, '')
    .trim()
    .slice(0, 160);
}

// Elanın əsas şəkli səhifə mətnindəki ilk böyük şəkil linkidir (saytın CDN-i).
function extractImage(raw: string): string | null {
  if (!raw) return null;
  const all = raw.match(/https?:\/\/[^\s)"'<>\]]+?(?:azstatic\.com|lalafo\.com)\/[^\s)"'<>\]]+?\.(?:jpe?g|png|webp)/gi) || [];
  const big = all.find((u) => /\/(full|f660x496|f460x34\d|original|posters)\//i.test(u));
  return big || all[0] || null;
}

function siteOf(url: string): string {
  try { return new URL(url).hostname.replace(/^(www|ru|en)\./, ''); } catch { return ''; }
}

function toResult(r: TavilyRow, category: string | null): WebResult {
  const title = cleanTitle(String(r.title || r.url));
  const { price, currency } = extractPrice(String(r.title || ''), String(r.content || ''));
  return {
    title,
    url: r.url.replace(/^https?:\/\/(ru|en)\./, 'https://'),   // AZ versiyası
    snippet: '',
    price,
    currency,
    site: siteOf(r.url),
    kind: 'product',
    category,
    image: extractImage(String(r.raw_content || '')),
    seller: null,
    priceFromIndex: true,
  };
}

function dedupe(items: WebResult[]): WebResult[] {
  const seen = new Set<string>();
  return items.filter((r) => {
    const k = r.url.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── Canlı yoxlama: Tavily Extract ───────────────────────────────────────────
// İndeksdə köhnə, SATIŞDAN ÇIXARILMIŞ elanlar da olur (yoxlanılıb: turbo.az-da
// bir çox BMW X5 linki "Satışdan çıxarılıb" idi). Ona görə hər namizədi Tavily
// Extract ilə CANLI açırıq: aktiv deyilsə atılır, qiymət və şəkil səhifənin
// özündən götürülür. 'advanced' rejim lazımdır — 'basic' tap.az/lalafo/kontakt
// və bəzi turbo.az səhifələrini açmır. Kredit: 5 link → 2 kredit.
interface LivePage { active: boolean; title: string | null; price: number | null; currency: string; image: string | null }

// Satılmış / silinmiş elan göstəriciləri. DİQQƏT: "Bu elan silinəcək" və "bərpası"
// turbo.az-ın AKTİV elanlarında da gizli pəncərədə olur — onlar göstərici deyil.
const INACTIVE = /Satışdan çıxarılıb|satışdan çıxarılmışdır|Elan silinib|Elan deaktiv|Bu elan artıq aktiv deyil|Объявление (удалено|снято)|Elan tapılmadı|Stokda yoxdur|Mövcud deyil/i;

export function livePrice(raw: string, url: string): { price: number | null; currency: string } {
  let text = raw.replace(/~~[^~\n]*~~/g, '');                 // üstündən xətt çəkilmiş köhnə qiymət
  // turbo.az: əsas qiymət "№ <id>" sətrindən ƏVVƏLdir; sonra oxşar elanların qiymətləri gəlir.
  if (/turbo\.az/.test(url)) {
    const cut = text.search(/\n\s*\*?\s*№\s*\d/);
    if (cut > 0) text = text.slice(0, cut);
  }
  // Şəkil sətirləri (qalereya 40+ sətir ola bilər) pəncərəni doldurmasın.
  const lines = text.split('\n').filter((l) => l.trim() && !/^\s*\[?!\[/.test(l));
  // ── Sayta xüsusi qaydalar (prod-da səhifələrin real mətninə baxılıb) ──
  // bina.az: qiymət başlıqdan sonrakı ilk "256 000 AZN3 560 AZN/m²" / "798 AZN/ay" sətridir.
  // Kirayədə "/ay" olduğu üçün ümumi qayda onu taksit sayıb atırdı → qiymət boş qalırdı.
  if (/bina\.az/.test(url)) {
    const h = lines.findIndex((l) => /^#\s/.test(l));
    for (const line of lines.slice(Math.max(0, h), h + 12)) {
      // Minlik ayırıcı adi boşluq yox, qırılmaz boşluqdur (\s onu da tutur).
      const m = line.match(/^\s*(\d{1,3}(?:\s\d{3})+|\d+)\s*(AZN|USD|EUR|₼|\$|€)/);
      if (m) { const price = parseNum(m[1]); if (price != null) return { price, currency: curOf(m[2]) }; }
    }
    return { price: null, currency: 'AZN' };
  }
  // tap.az: elanın qiyməti başlığın YANINDADIR (±3 sətir). Səhifənin sonundakı
  // rəqəmlər başqa şeydir — kirayə elanında 90 m² mənzilə "217₼" oxunmuşdu.
  if (/tap\.az/.test(url)) {
    const h = lines.findIndex((l) => /^#\s/.test(l));
    if (h >= 0) {
      for (const line of lines.slice(Math.max(0, h - 3), h + 4)) {
        const m = line.match(new RegExp(`^\\s*(${NUM})\\s*(AZN|₼|\\$|USD|€|EUR)\\s*$`, 'i'));
        if (m) { const price = parseNum(m[1]); if (price != null) return { price, currency: curOf(m[2]) }; }
      }
      return { price: null, currency: 'AZN' };
    }
  }
  // Əsas qiymət başlığa ("# ...") yaxındır; aşağıda oxşar məhsulların qiymətləri olur.
  // turbo.az-da artıq "№" sətrində kəsilib — pəncərə lazım deyil.
  const ti = lines.findIndex((l) => /^#\s/.test(l));
  let win = ti >= 0 && !/turbo\.az/.test(url) ? lines.slice(Math.max(0, ti - 25), ti + 40) : lines;
  // "Oxşar məhsullar" bölməsindən sonrakı qiymətlər BAŞQA məhsullarındır (bytelecom.az-da
  // stokda olmayan iPhone 17-yə oxşar məhsulun 3889 ₼ qiyməti oxunmuşdu).
  const rel = win.findIndex((l, i) => i > Math.min(ti, 25) && /^[#*\s]*(Similar products|Related products|Oxşar məhsullar|Bənzər məhsullar|Oxşar elanlar|Digər məhsullar|Похожие товары|Tövsiyə olunan|Son baxılanlar|Bunlara da bax)/i.test(l));
  if (ti >= 0 && rel > 0) win = win.slice(0, rel);
  const CUR = '(AZN|₼|\\$|USD|€|EUR)(?![A-Za-z])';
  // 1) Qalın yazılmış qiymət (mağazalarda əsas qiymət belədir: **1799.99 ₼**).
  const bold = win.join('\n').match(new RegExp(`\\*\\*\\s*(${NUM})\\s*${CUR}\\s*\\*\\*`, 'i'));
  if (bold) {
    const price = parseNum(bold[1]);
    if (price != null) return { price, currency: curOf(bold[2]) };
  }
  // 2) Qiymətlə BAŞLAYAN ilk sətir (taksit / ilkin ödəniş / bərpa sətirləri xaric).
  const re = new RegExp(`^\\s*\\[?\\s*(${NUM})\\s*${CUR}`, 'i');
  for (const line of win) {
    if (/bərpa|-dən\b|dən$|aylıq|ayda|\/ay\b|\bx\s*\d+|\d+\s*ay\b|taksit|installment|cash purchase|ilkin|month|kredit|hissə-hissə|nisyə/i.test(line)) continue;
    const m = line.match(re);
    if (m) {
      const price = parseNum(m[1]);
      if (price == null) continue;
      // Ardıcıl iki qiymət sətri = köhnə + endirimli (irshad.az: "2899.99 AZN" / "2499.99 AZN") — kiçiyi cari qiymətdir.
      const next = win[win.indexOf(line) + 1]?.match(re);
      const p2 = next ? parseNum(next[1]) : null;
      return { price: p2 != null && p2 < price ? p2 : price, currency: curOf(m[2]) };
    }
  }
  return { price: null, currency: 'AZN' };
}

function liveImage(images: string[], raw: string): string | null {
  const good = (u: string) => /^https?:\/\//.test(u) && !/countdown|banner|logo|icon|favicon|sprite|placeholder|avatar|\.svg/i.test(u);
  const list = (images || []).filter(good);
  const big = list.find((u) => /\/(full|f660x496|original|posters|large|product)/i.test(u));
  return big || list[0] || extractImage(raw);
}

interface RawPage { raw: string; images: string[] }

// Tavily Extract — səhifələrin canlı mətni (markdown) və şəkilləri.
// Tavily bəzən ilk cəhddə "Failed to fetch url" qaytarır, ikincidə açır (prod-da
// ölçülüb: tap.az/turbo.az linklərinin bir hissəsi yalnız təkrar cəhddə açılır) —
// açılmayanlar BİR dəfə yenidən soruşulur.
async function extractRaw(urls: string[]): Promise<Map<string, RawPage>> {
  const out = await extractOnce(urls);
  const missed = urls.filter((u) => !out.has(u));
  if (missed.length && urls.length) {
    const again = await extractOnce(missed);
    for (const [u, p] of again) out.set(u, p);
    console.log('[tavilyListings] extract təkrar:', missed.length, '| əlavə açılan:', again.size);
  }
  return out;
}

async function extractOnce(urls: string[]): Promise<Map<string, RawPage>> {
  const out = new Map<string, RawPage>();
  if (!urls.length) return out;
  try {
    const resp = await fetch('https://api.tavily.com/extract', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
      body: JSON.stringify({ urls, extract_depth: 'advanced', format: 'markdown', include_images: true }),
      signal: AbortSignal.timeout(25000),
    });
    if (!resp.ok) {
      console.error('[tavilyListings] extract HTTP', resp.status, (await resp.text().catch(() => '')).slice(0, 200));
      return out;
    }
    const j: any = await resp.json();
    for (const x of (Array.isArray(j?.results) ? j.results : [])) {
      const raw = String(x?.raw_content || '');
      if (!x?.url || !raw) continue;
      out.set(x.url, { raw, images: Array.isArray(x.images) ? x.images : [] });
    }
  } catch (e: any) {
    console.error('[tavilyListings] extract xəta:', e?.name, e?.message);
  }
  return out;
}

async function extractLive(urls: string[]): Promise<Map<string, LivePage>> {
  const pages = await extractRaw(urls);
  const out = new Map<string, LivePage>();
  for (const [url, { raw, images }] of pages) {
    // Başlıqdakı markdown linki mətnə çevir: "…, [Yasamal r.](/baki/yasamal)" → "…, Yasamal r."
    const title = raw.match(/^#\s+(.+)$/m)?.[1]?.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim() || null;
    out.set(url, {
      active: !INACTIVE.test(raw),
      title: title ? title.slice(0, 160) : null,
      ...livePrice(raw, url),
      image: liveImage(images, raw),
    });
  }
  console.log('[tavilyListings] extract:', urls.length, '| açılan:', out.size, '| aktiv:', [...out.values()].filter((p) => p.active).length);
  return out;
}

// ── Kateqoriya səhifələrindən məhsul kartları ───────────────────────────────
// Ümumi adla axtarışda ("soyuducu", "paltaryuyan") Tavily əsasən mağazaların
// KATEQORİYA səhifələrini qaytarır. Onları canlı açıb içindəki məhsul kartlarını
// götürürük. Kart markdown-da belədir:
//   [![Image 23: Soyuducu Hitachi R-W660...](şəkil) - 790 ₼ ... #### Soyuducu Hitachi R-W660...
//    3599.99 ₼2809.99 ₼ 18 ay 156.11 ₼ Səbətə at](https://bakuelectronics.az/mehsul/...)
// Qiymət: endirim ("- 790 ₼") və aylıq taksit ("18 ay 156.11 ₼") xaric, qalanların
// ən kiçiyi (köhnə qiymət həmişə yenisindən böyükdür).
function cardPrice(text: string): { price: number | null; currency: string } {
  const t = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/~~[^~]*~~/g, ' ');
  // Valyuta: ₼ / AZN / "M" / "man" (soliton.az "289.99 M") / $ / €.
  const re = new RegExp(`(${NUM})\\s*(₼|AZN|man\\b|M\\b|\\$|USD|€|EUR)`, 'g');
  const vals: { v: number; cur: string }[] = [];
  for (const m of t.matchAll(re)) {
    const idx = m.index || 0;
    const before = t.slice(Math.max(0, idx - 14), idx);
    const after = t.slice(idx + m[0].length, idx + m[0].length + 24);
    if (/[-−–]\s*$/.test(before)) continue;                                   // endirim məbləği ("- 790 ₼")
    if (/(\d+\s*(ay|month)|aylıq|ayda|\bx)\s*\**\s*$/i.test(before) || /^\s*(\/\s*ay|x\s*\d)/i.test(after)) continue;  // taksit
    if (/^\s*(cash purchase|nağd|naghd|discount|endirim|ilkin|bonus)/i.test(after)) continue;          // nağd endirim / ilkin ödəniş
    if (/qənaət|endirim|bonus|keşbek|cashback|%/i.test(before)) continue;
    const v = parseNum(m[1]);
    if (v != null) vals.push({ v, cur: /^(M|man)$/i.test(m[2]) ? 'AZN' : curOf(m[2]) });
    if (vals.length >= 2) break;                                               // yeni + köhnə qiymət
  }
  if (!vals.length) {
    // Valyuta işarəsi olmayan kartlar (texnohome.az: "-600.00 / 3799.99 / 3199.99" ayrı
    // sətirlərdə) — yalnız qəpikli rəqəmdən ibarət sətirlər; "-" ilə başlayan endirimdir.
    const bare = t.split('\n').map((l) => l.trim()).filter((l) => /^\d{1,3}(?:[ ,]?\d{3})*\.\d{2}$/.test(l))
      .map((l) => parseNum(l.replace(/[ ,]/g, ''))).filter((n): n is number => n != null);
    return bare.length ? { price: Math.min(...bare.slice(0, 2)), currency: 'AZN' } : { price: null, currency: 'AZN' };
  }
  const best = vals.reduce((a, b) => (b.v < a.v ? b : a));                    // köhnə qiymət həmişə böyükdür
  return { price: best.v, currency: best.cur };
}

function absUrl(u: string, base: string): string | null {
  try { const x = new URL(u, base); return /^https?:$/.test(x.protocol) ? x.toString() : null; } catch { return null; }
}

// Kateqoriya səhifəsindəki məhsul kartları. Saytlarda iki düzülüş var:
//  (a) bütün kart linkin içindədir: [![ad](şəkil) ... #### Ad 3599 ₼2809 ₼ 18 ay 156 ₼](/mehsul/...)
//  (b) şəkil-link, sonra ad və qiymət ayrıca: [![ad](şəkil)](/m/...) ... 289.99 M479.99 M
// Hər iki halda kart = məhsulun ilk linkinin başlanğıcından NÖVBƏTİ məhsulunkuna qədər.
export function harvestCards(raw: string, pageUrl: string, tokens: string[], limit = 6): WebResult[] {
  const site = siteOf(pageUrl);
  const first = new Map<string, number>();
  for (const m of raw.matchAll(/\]\(([^)\s]+)\)/g)) {
    const url = absUrl(m[1], pageUrl);
    if (!url || siteOf(url) !== site || !isListingUrl(url) || url.replace(/[?#].*$/, '') === pageUrl.replace(/[?#].*$/, '')) continue;
    if (/\.(jpe?g|png|webp|gif|svg)(\?|$)|\/(wp-content|uploads|media|images|static)\//i.test(url)) continue;   // şəkil faylı
    if (!first.has(url)) first.set(url, m.index || 0);
  }
  const cards = [...first.entries()].map(([url, at]) => {
    const img = raw.lastIndexOf('[![', at);
    return { url, start: img >= 0 && at - img < 2500 ? img : raw.lastIndexOf('[', at) };
  }).sort((x, y) => x.start - y.start);

  const out: WebResult[] = [];
  for (let i = 0; i < cards.length && out.length < limit; i++) {
    const { url, start } = cards[i];
    const end = Math.min(i + 1 < cards.length ? cards[i + 1].start : raw.length, start + 3000);
    const text = raw.slice(start, end);
    const esc = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const linkText = [...text.matchAll(/\[([^\]!\[][^\]]{3,})\]\(([^)\s]+)\)/g)]
      .find((m) => absUrl(m[2], pageUrl) === url)?.[1];
    // Başlıq "### [Ad](link)" formasındadırsa, link MƏHZ bu məhsula aparmalıdır —
    // əks halda kart sərhədi qarışıb (başqa məhsulun adı/qiyməti), kartı atırıq.
    // Yalnız qiymətdən ibarət başlıq ("#### 3 700 ₼" — taya.az) ad deyil, növbətisinə bax.
    const hm = [...text.matchAll(/#{2,6}\s*([^#\n]+?)\s*(?:\n|$)/g)].map((m) => m[1])
      .find((h) => !/^[\d\s.,]+(₼|AZN|M|man|\$|€)?$/i.test(h.trim())) || '';
    const hl = hm.match(/^\[([^\]]+)\]\(([^)\s]+)/);
    if (hl && absUrl(hl[2], pageUrl)?.replace(/\/+$/, '') !== url.replace(/\/+$/, '')) continue;
    const heading = hl ? hl[1] : hm;
    const alt = text.match(/!\[(?!Image\s*\d+\s*\])(?:Image\s*\d+\s*:\s*)?([^\]]{4,})\]/)?.[1];
    void esc;
    const name = (linkText || heading || alt || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    // Ad sorğunu daşımalıdır VƏ YA məhsul həmin kateqoriyanın öz bölməsindədir
    // (soliton: ".../soyuducular/2026...-riffel-rtt-14716" — adda "soyuducu" yoxdur).
    const pagePath = (() => { try { return new URL(pageUrl).pathname.replace(/\/+$/, ''); } catch { return ''; } })();
    const inCategory = pagePath.length > 3 && new URL(url).pathname.startsWith(pagePath + '/');
    if (!name || /\?$|nələrə|necə |seçərkən|məsləhət/i.test(name)) continue;          // məqalə kartları
    if (!matchesQuery(name, tokens) && !inCategory) continue;
    const { price, currency } = cardPrice(text);
    if (price == null) continue;
    const imgUrl = [...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]).find((u) => !u.startsWith('data:'));
    out.push({
      title: name,
      url,
      snippet: '',
      price,
      currency,
      site,
      kind: 'product',
      category: null,
      image: imgUrl ? absUrl(imgUrl, pageUrl) : null,
      seller: null,
      priceFromIndex: false,      // kateqoriya səhifəsi indicə canlı açılıb
    });
  }
  return out;
}

async function categoryCards(pages: string[], tokens: string[], perPage = 6): Promise<WebResult[]> {
  const raw = await extractRaw(pages);
  const lists = pages.map((u) => {
    const p = raw.get(u);
    return p ? harvestCards(p.raw, u, tokens, perPage) : [];
  });
  console.log('[tavilyListings] kateqoriya səhifələri:', pages.length, '| açılan:', raw.size, '| kart:', lists.map((l) => l.length).join('/'));
  // Səhifələr arasında növbə ilə — bir mağaza bütün nəticələri tutmasın.
  const out: WebResult[] = [];
  for (let i = 0; i < perPage; i++) for (const l of lists) if (l[i]) out.push(l[i]);
  return out;
}

// Namizədləri canlı yoxla: aktiv elanlar canlı qiymət/şəkillə (priceFromIndex=false),
// satışdan çıxarılmışlar atılır. Açıla bilməyənlər yalnız aktiv nəticə AZ olanda
// indeks məlumatı ilə saxlanılır (kartda "qiymət saytda dəyişə bilər").
async function verifyLive(items: WebResult[], min = 5): Promise<WebResult[]> {
  const live = await extractLive(items.map((r) => r.url));
  const ok: WebResult[] = [];
  const unknown: WebResult[] = [];
  for (const r of items) {
    const p = live.get(r.url);
    if (!p) { unknown.push(r); continue; }
    if (!p.active) continue;                                   // satılıb / silinib
    ok.push({
      ...r,
      title: p.title && p.title.length > 3 ? p.title : r.title,
      price: p.price ?? r.price,
      currency: p.price != null ? p.currency : r.currency,
      image: p.image || r.image,
      priceFromIndex: p.price == null,
    });
  }
  return ok.length >= min ? ok : [...ok, ...unknown.slice(0, min - ok.length)];
}

// ── Maşın ───────────────────────────────────────────────────────────────────
// Yalnız konkret maşın elanları: turbo.az/autos/<id>-<slug> və tap.az-ın
// "Avtomobillər" bölməsi. Model dəqiq olmalıdır: "bmw x5" → "BMW X5 M" yox
// (turbo.az linkinin slug-ı ilə yoxlanılır).
// `onCandidates` — canlı yoxlamadan ƏVVƏL indeks namizədlərini bildirir (iki mərhələli
// göstərmə: istifadəçi kartları dərhal görür, yoxlama arxada davam edir).
type OnCandidates = (items: WebResult[]) => void;

export async function tavilyCarListings(car: CarQuery, onCandidates?: OnCandidates): Promise<{ results: WebResult[]; error?: string }> {
  const name = car.classLetter
    ? `${car.makeName} ${car.classLetter.toUpperCase()}-Class`
    : `${car.makeName} ${car.modelIds.length === 1 ? car.modelName || '' : ''}`.trim();
  const [main, extra] = await Promise.all([tavily(`${name} satılır`, ['turbo.az', 'tap.az'], 20), tavily(name, ['autonet.az'], 20)]);
  if (!Array.isArray(main)) return { results: [], error: main.error };
  const rows = [...main, ...(Array.isArray(extra) ? extra : [])];

  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const wantSlug = car.classLetter ? null : slug(name);
  const makeTokens = queryTokens(car.makeName);
  const out: WebResult[] = [];
  for (const r of rows) {
    if (!r?.url) continue;
    const turbo = r.url.match(/^https?:\/\/(?:www\.)?turbo\.az\/autos\/\d+-([a-z0-9-]+)/i);
    const tapCar = /^https?:\/\/(?:www\.)?tap\.az\/elanlar\/neqliyyat\/avtomobiller\/\d+/i.test(r.url);
    const autonet = /^https?:\/\/(?:www\.)?autonet\.az\/avtomobil\/[a-z0-9-]+-\d+\/?$/i.test(r.url);
    if (!turbo && !tapCar && !autonet) continue;
    const res = toResult(r, tapCar ? 'neqliyyat/avtomobiller' : autonet ? 'autonet.az/avtomobil' : 'turbo.az/autos');
    if (turbo) {
      if (wantSlug && turbo[1] !== wantSlug) continue;                    // "bmw-x5-m" ≠ "bmw-x5"
      if (car.classLetter && !new RegExp(`-${car.classLetter}-?\\d{2,3}`, 'i').test(turbo[1])) continue;
    } else {
      if (!matchesQuery(res.title, makeTokens)) continue;
      if (car.classLetter ? !new RegExp(`\\b${car.classLetter}[ -]?\\d{2,3}\\b`, 'i').test(res.title)
        : car.modelName && !matchesQuery(res.title.split(',')[0], queryTokens(name))) continue;
    }
    out.push(res);
  }
  console.log('[tavilyListings] maşın:', name, '| xam:', rows.length, '| elan:', out.length);
  // turbo.az birinci (maşın üçün əsas sayt), ən çox 12 namizəd canlı yoxlanılır.
  const cands = dedupe(out).sort((a, b) => (a.site === 'turbo.az' ? 0 : 1) - (b.site === 'turbo.az' ? 0 : 1)).slice(0, 15);
  if (cands.length) onCandidates?.(cands);
  return { results: await verifyLive(cands) };
}

// ── Digər məhsullar ─────────────────────────────────────────────────────────
// AZ elan/mağaza saytları; yalnız konkret elan/məhsul linkləri (kateqoriya,
// axtarış, ana səhifə yox). tap.az-da kateqoriya linkin özündədir.
const SHOP_DOMAINS = [
  'tap.az', 'lalafo.az', 'umico.az', 'birmarket.az', 'kontakt.az', 'irshad.az',
  'bakuelectronics.az', 'soliton.az', 'texnomart.az', 'optimal.az', 'trendyol.az',
];

// `anyLang` — rus/ingilis səhifələri də keçsin (mağaza müqayisəsində hər saytdan onsuz da
// BİR təklif seçilir; indeksdə bəzi mağazaların yalnız /en/ səhifəsi olur — qiymət eynidir).
function isListingUrl(url: string, anyLang = false): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www|ru|en)\./, '');
    const path = u.pathname.replace(/\/+$/, '');
    if (u.search && /[?&](q|query|keywords|search|name|page|p|q%5B|p%5B)=/i.test(u.search)) return false;
    // Dil versiyaları (eyni məhsulun rus/ingilis səhifəsi) — təkrar olmasın.
    if (!anyLang && (/^(ru|en)\./.test(u.hostname) || /^\/(ru|en)(\/|$)/.test(u.pathname) || /-(ru|en)$/.test(path))) return false;
    if (/\/(tags?|teq|etiket)\/|qiymetleri|qiymeti|qiymet(\/|$)|\/compare|\/(blog|xeberler|xeber|news|novosti|icmal|mehsul-icmali|meqale|meqaleler|articles?|review)\//i.test(path + '/')) return false;
    if (host === 'tap.az') return /^\/elanlar\/[^/]+\/[^/]+\/\d+$/.test(path);
    if (host === 'lalafo.az') return /\/ads\/.+-id-\d+$/.test(path);
    if (host === 'turbo.az') return /^\/autos\/\d+/.test(path);
    if (host === 'ustalar.az') return /-\d+\.html$/.test(path);                    // /santexnik-ustasi-79051.html
    if (host === 'taya.az') return /^\/(az|ru|en)\/[^/]+\/[^/]+\/\d+$/.test(path);  // /az/<bölmə>/<növ>/<id>
    if (host === 'birmarket.az') return /\/product\/\d+-/.test(path);
    if (host === 'texnohome.az' || host === 'bytelecom.az') return /\/product\/[^/]+$/.test(path);
    if (host === 'irshad.az') return /\/(mehsullar|products)\/[^/]+$/.test(path);
    if (host === 'smartelectronics.az') return /\/mehsullar\/[^/]+$/.test(path);
    if (host === 'bakuelectronics.az') return /\/mehsul\/[^/]+$/.test(path);
    if (host === 'soliton.az') return /\/\d{12,}-[^/]+\.html$/.test(path);
    if (host === 'embawood.az') return /product_id=\d+/.test(u.search) || (path.split('/').filter(Boolean).length >= 2 && !/\/(index\.php)$/.test(path) && (path.split('/').pop() || '').split('-').length >= 2);
    // Mağazalar: rəqəmsal ID və ya uzun slug (məhsul səhifəsi).
    if (!path || /\/(search|axtaris|catalogsearch|category|categories|brand|brands|kateqoriya)(\/|$)/i.test(path)) return false;
    // Mağaza məhsul səhifəsi: son seqment ən azı 4 hissəli slug ("iphone-15-128-gb-blue");
    // "apple-iphone-15" kimi qısa sluglar adətən model/kateqoriya səhifəsidir.
    const last = path.split('/').filter(Boolean).pop() || '';
    return last.split('-').length >= 4 || /\d{5,}/.test(last);
  } catch { return false; }
}

// ── Seçilmiş sahə üzrə (istifadəçi «Maşın / Daşınmaz əmlak / Digər» seçib) ────
// Yalnız həmin sahənin saytları və yalnız konkret elan linkləri:
//   car        → turbo.az/autos/<id>, tap.az «Avtomobillər»
//   realestate → bina.az/items/<id>, tap.az «Daşınmaz əmlak»
//   other      → tap.az, lalafo.az elanları
export async function tavilyScopeListings(q: string, scope: SearchScope, onCandidates?: OnCandidates): Promise<{ results: WebResult[]; error?: string }> {
  const domains = SOURCES[scope].classifieds;
  // Sahənin öz ixtisas saytı (ustalar.az, taya.az) — tap/lalafo-dan ayrıca soruşulur.
  const special = domains.filter((d) => !['turbo.az', 'bina.az', 'tap.az', 'lalafo.az'].includes(d));
  // HƏR SAYT AYRICA soruşulur. Prod-da ölçülüb: iki sayt bir sorğuda olanda
  // indeks əsasən siyahı/axtarış səhifələri qaytarır (bina.az elanı 0–6, tap.az 0),
  // ayrı-ayrı soruşanda isə hər saytdan 10–18 konkret elan linki gəlir.
  const jobs: Promise<TavilyRow[] | { error: string }>[] = scope === 'car'
    // Maşında birgə sorğu turbo.az elanlarını yaxşı gətirir (ayrıca soruşanda 0 çıxdı).
    ? [tavily(`${q} satılır`, ['turbo.az', 'tap.az'], 20), tavily(`${q} avtomobil`, ['tap.az'], 20), tavily(q, ['autonet.az'], 20)]
    : scope === 'realestate'
      // bina.az-da nəticə sorğudan çox asılıdır — iki variant, biri mütləq elan gətirir.
      ? [tavily(q, ['bina.az'], 20), tavily(`${q} satılır elan`, ['bina.az'], 20), tavily(q, ['tap.az'], 20)]
      : [tavily(q, ['tap.az', 'lalafo.az'], 20), tavily(q, ['lalafo.az'], 20),
        ...special.filter((d) => !SEARCH_PAGES[d]).map((d) => tavily(q, [d], 20))];
  // İxtisas saytının öz axtarış səhifəsi (taya.az) — canlı açılır, kartlar götürülür.
  const pages = special.filter((d) => SEARCH_PAGES[d]).map((d) => SEARCH_PAGES[d](q));
  const cardsJob = pages.length ? categoryCards(pages, queryTokens(q), 8) : Promise.resolve([] as WebResult[]);
  const lists = await Promise.all(jobs);
  if (lists.every((l) => !Array.isArray(l))) return { results: [], error: (lists[0] as { error: string }).error };
  const rows = lists.flatMap((l) => (Array.isArray(l) ? l : []));
  const tokens = queryTokens(q);
  const out: WebResult[] = [];
  for (const r of rows) {
    if (!r?.url) continue;
    let path = '';
    try { path = new URL(r.url).pathname.replace(/\/+$/, ''); } catch { continue; }
    const site = siteOf(r.url);
    let category: string | null = site === 'tap.az' ? path.split('/').slice(2, 4).join('/') : null;
    if (scope === 'car') {
      const turbo = site === 'turbo.az' && /^\/autos\/\d+/.test(path);
      const tapCar = site === 'tap.az' && /^\/elanlar\/neqliyyat\/avtomobiller\/\d+$/.test(path);
      const autonet = site === 'autonet.az' && /^\/avtomobil\/[a-z0-9-]+-\d+$/.test(path);
      if (!turbo && !tapCar && !autonet) continue;
      if (turbo) category = 'turbo.az/autos';
    } else if (scope === 'realestate') {
      const bina = site === 'bina.az' && /^\/items\/\d+$/.test(path);
      const tapHome = site === 'tap.az' && /^\/elanlar\/dasinmaz-emlak\/[^/]+\/\d+$/.test(path);
      if (!bina && !tapHome) continue;
      if (bina) category = 'bina.az/items';
    } else {
      if (!domains.includes(site) || !isListingUrl(r.url)) continue;
    }
    const res = toResult(r, category);
    // Əmlakda başlıq sorğunu sözbəsöz daşımır ("3 otaqlı mənzil Yasamal" ↔
    // "Satılır 3 otaqlı yeni tikili 95 m², Yasamal r.") — indeksin uyğunluğuna güvənirik.
    if (scope !== 'realestate' && !matchesQuery(res.title, tokens)
      && !matchesQuery(decodeURIComponent(path).replace(/[-_/]+/g, ' '), tokens)) continue;
    out.push(res);
  }
  console.log('[tavilyListings] sahə:', scope, '| sorğu:', q, '| xam:', rows.length, '| elan:', out.length);
  // Saytlar növbə ilə (birinci sayt əvvəl) — canlı yoxlamaya hər saytdan namizəd düşsün.
  const uniq = dedupe(out);
  const bySite = domains.map((d) => uniq.filter((r) => r.site === d));
  const cands: WebResult[] = [];
  for (let i = 0; cands.length < 12 && bySite.some((l) => i < l.length); i++) for (const l of bySite) if (l[i] && cands.length < 12) cands.push(l[i]);
  if (cands.length) onCandidates?.(cands);
  const [live, cards] = await Promise.all([cands.length ? verifyLive(cands) : Promise.resolve([] as WebResult[]), cardsJob]);
  return { results: dedupe([...cards, ...live]) };
}

export async function tavilyProductListings(q: string, onCandidates?: OnCandidates): Promise<{ results: WebResult[]; error?: string }> {
  // İki paralel axtarış: elan saytları (tap.az, lalafo.az) və mağazalar — əks halda
  // mağaza səhifələri elanları sıxışdırıb çıxarır.
  const [ads, shops] = await Promise.all([
    tavily(q, ['tap.az', 'lalafo.az'], 15),
    tavily(q, SHOP_DOMAINS.filter((d) => d !== 'tap.az' && d !== 'lalafo.az'), 15),
  ]);
  if (!Array.isArray(ads) && !Array.isArray(shops)) return { results: [], error: ads.error };
  // Növbə ilə birləşdir: elan, mağaza, elan, mağaza ...
  const a = Array.isArray(ads) ? ads : [], b = Array.isArray(shops) ? shops : [];
  const rows: TavilyRow[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if (a[i]) rows.push(a[i]); if (b[i]) rows.push(b[i]); }
  const tokens = queryTokens(q);
  const out: WebResult[] = [];
  const catPages: string[] = [];
  for (const r of rows) {
    if (!r?.url) continue;
    if (!isListingUrl(r.url)) {
      // Mağazanın kateqoriya/brend səhifəsi — içindəki kartlar üçün (tap/lalafo-nunkular açılmır).
      const site = siteOf(r.url);
      if (!['tap.az', 'lalafo.az', 'turbo.az'].includes(site) && !/\/(blog|bloq|xeber|news|pages|aksiya|kampaniya)/i.test(r.url)
        && !/^https?:\/\/(ru|en)\.|\/(ru|en)\//.test(r.url)
        && (matchesQuery(String(r.title || ''), tokens) || matchesQuery(decodeURIComponent(r.url).replace(/[-_/]+/g, ' '), tokens))
        && !catPages.some((u) => siteOf(u) === site) && catPages.length < 4) catPages.push(r.url);
      continue;
    }
    const site = siteOf(r.url);
    const category = site === 'tap.az' ? new URL(r.url).pathname.split('/').slice(2, 4).join('/') : null;
    const res = toResult(r, category);
    if (!matchesQuery(res.title, tokens)) continue;
    // Mağaza saytlarında (tap/lalafo xaric) məhsul linkinin slug-ı da sorğunu daşımalıdır
    // ("soyuducu-samsung-rb29..." ✓, kateqoriya ".../stasionar/soyuducu" ✗).
    if (!['tap.az', 'lalafo.az', 'turbo.az'].includes(site)) {
      const last = decodeURIComponent(new URL(res.url).pathname.split('/').filter(Boolean).pop() || '').replace(/[-_]+/g, ' ');
      if (!matchesQuery(last, tokens)) continue;
    }
    out.push(res);
  }
  console.log('[tavilyListings] məhsul:', q, '| xam:', rows.length, '| elan:', out.length, '| kateqoriya:', catPages.length);
  if (out.length) onCandidates?.(dedupe(out).slice(0, 15));
  // Elan linkləri canlı yoxlanılır; paralel olaraq kateqoriya səhifələrindən kartlar.
  const [listings, cards] = await Promise.all([
    out.length ? verifyLive(dedupe(out).slice(0, 15)) : Promise.resolve([] as WebResult[]),
    catPages.length ? categoryCards(catPages, tokens) : Promise.resolve([] as WebResult[]),
  ]);
  // Canlı yoxlanılmış ayrı elanlar əvvəl, sonra kateqoriya kartları, sonda indeks.
  const liveFirst = [...listings.filter((r) => !r.priceFromIndex), ...cards, ...listings.filter((r) => r.priceFromIndex)];
  const tidy = liveFirst
    // Başlığa yapışan qiymət mətni: "Robot tozsoran Xiaomi H50 1999.99 ₼" → "... H50"
    .map((r) => ({ ...r, title: r.title.replace(new RegExp(`\\s*(${NUM})\\s*(₼|AZN|M)(\\s|$).*$`), '').trim() || r.title }))
    // Kateqoriya adları ("TV, audio və video"): rəqəmsiz + "və" — məhsul deyil.
    .filter((r) => !(/(^|\s)v[əe](\s|$)/i.test(r.title) && !/\d/.test(r.title)));
  return { results: dedupe(tidy) };
}

// ── MAĞAZA MÜQAYİSƏSİ ───────────────────────────────────────────────────────
// "iphone 17" → hər mağazada bu məhsulun qiyməti. Addımlar:
//   1) Namizədlər: hər mağaza indeksdə AYRICA soruşulur (bir sorğuda bir neçə sayt
//      olanda nəticəni 1-2 sayt tutur və əsas model əvəzinə Pro/aksesuar gəlir).
//      Öz axtarış səhifəsi olan mağazalar (SEARCH_PAGES) indeksdən soruşulmur —
//      səhifə canlı açılır, kartlar oradan götürülür.
//   2) Qiymət — üç pilləli, ən etibarlıdan başlayaraq:
//        a) səhifə BİRBAŞA açılır (JSON-LD / meta qiymət) — sayt serverə icazə verirsə;
//        b) Tavily Extract ilə canlı açılır;
//        c) indeksdəki səhifə mətnindən (priceFromIndex — "saytda dəyişə bilər").
//      kontakt.az / irshad.az-da qiymət JS ilə yüklənir və birbaşa sorğu bağlıdır —
//      onlarda yalnız (c) işləyir, yəni indeksdə qiyməti olan səhifələr görünür.
// Nəticə — qiymətli bütün uyğun təkliflər; hər saytdan ən ucuzunu seçib düzmək
// çağıranın işidir (webSearchAI.pickStoreOffers).
const LANG_RANK = (u: string) => (/^https?:\/\/ru\.|\/ru\/|-ru$/.test(u) ? 2 : /^https?:\/\/en\.|\/en\/|-en$/.test(u) ? 1 : 0);
const PER_STORE = 2;          // hər mağazadan qiyməti yoxlanılan məhsul səhifəsi

export async function tavilyStoreListings(q: string, stores: string[], onCandidates?: OnCandidates): Promise<{ results: WebResult[]; error?: string }> {
  if (!stores.length) return { results: [] };
  const tokens = queryTokens(q);
  const pages = stores.filter((d) => SEARCH_PAGES[d]).map((d) => SEARCH_PAGES[d](q));
  const cardsJob = pages.length ? categoryCards(pages, tokens, 12) : Promise.resolve([] as WebResult[]);
  const indexed = stores.filter((d) => !SEARCH_PAGES[d]);
  const lists = await Promise.all(indexed.map((d) => tavily(q, [d], 20)));
  const error = lists.length && lists.every((l) => !Array.isArray(l)) ? (lists[0] as { error: string }).error : undefined;

  const cands: WebResult[] = [];
  lists.forEach((rows, li) => {
    if (!Array.isArray(rows)) return;
    const site = indexed[li];
    const products: WebResult[] = [];
    for (const r of rows) {
      if (!r?.url || siteOf(r.url) !== site || !isListingUrl(r.url, true)) continue;   // api.kontakt.az, bloq, kateqoriya ...
      let slug = '';
      try { slug = decodeURIComponent(new URL(r.url).pathname).replace(/[-_/+.]+/g, ' '); } catch { continue; }
      const res = { ...toResult(r, null), url: r.url };    // dil versiyası olduğu kimi qalsın
      res.title = res.title.replace(/\s+[–|]\s+.*$/, '').replace(/\s+-\s+(qiym[əe]ti|price|Kontakt|Music Gallery|Soliton|Smart Electronics|Bytelecom|Baku Electronics|[İI]r[şs]ad).*$/i, '').trim() || res.title;
      // Başlıq rusca/ingiliscə ola bilər — slug həmişə latın hərflidir.
      if (!matchesQuery(res.title, tokens) && !matchesQuery(slug, tokens)) continue;
      if (!matchesQuery(res.title, tokens)) res.title = slug.trim().split(' ').slice(-8).join(' ');
      // İndeksdəki səhifə mətnindən qiymət (canlı açılmasa ehtiyat kimi qalır).
      const idx = livePrice(String(r.raw_content || ''), r.url);
      if (idx.price != null) { res.price = idx.price; res.currency = idx.currency; }
      products.push(res);
    }
    // Variant / aksesuar süzgəci qiymət yoxlamasından ƏVVƏL — sorğu qab və şüşəyə getməsin.
    // Əsas model varsa yalnız o; yoxdursa variantlar (yekunda ümumi süzgəc qərar verir).
    const relevant = refineRelevance(dedupe(products), q, 1)
      .sort((a, b) => (LANG_RANK(a.url) - LANG_RANK(b.url)) || ((a.price == null ? 1 : 0) - (b.price == null ? 1 : 0)));
    cands.push(...relevant.slice(0, PER_STORE));
  });
  console.log('[tavilyListings] mağazalar:', q, '| indeks:', indexed.map((d, i) => `${d}=${Array.isArray(lists[i]) ? (lists[i] as TavilyRow[]).length : 'x'}`).join(' '),
    '| namizəd:', cands.length, '| axtarış səhifəsi:', pages.length);
  if (process.env.DEBUG_WEBSEARCH) console.log('[tavilyListings] DEBUG namizədlər:', cands.map((r) => `${r.price} ${r.url}`));
  const priced = cands.filter((r) => r.price != null);
  if (priced.length) onCandidates?.(priced);

  // (a) birbaşa
  const direct = await Promise.all(cands.map((r) => fetchProductPage(r.url).catch(() => null)));
  const out: WebResult[] = [];
  const need: WebResult[] = [];
  cands.forEach((r, i) => {
    const pg = direct[i];
    if (pg && pg.price != null) {
      const title = (pg.title || '').replace(/\s+[–|-]\s+.*$/, '').trim();
      out.push({ ...r, title: title.length > 3 ? title.slice(0, 160) : r.title, price: pg.price, currency: pg.currency, image: pg.image || r.image, priceFromIndex: false });
    } else need.push(r);
  });
  // (b) Tavily Extract → (c) indeks qiyməti (verifyLive açılmayanı indeks məlumatı ilə saxlayır)
  const [viaExtract, cards] = await Promise.all([need.length ? verifyLive(need, need.length) : Promise.resolve([] as WebResult[]), cardsJob]);
  console.log('[tavilyListings] mağaza qiymətləri — birbaşa:', out.length, '| extract/indeks:', viaExtract.filter((r) => r.price != null).length,
    '| kart:', cards.length, '| qiymətsiz:', viaExtract.filter((r) => r.price == null).map((r) => r.site).join(',') || '-');
  const tidy = [...out, ...viaExtract, ...cards]
    .map((r) => ({ ...r, title: r.title.replace(new RegExp(`\\s*(${NUM})\\s*(₼|AZN|M)(?=\\s|\\d|$).*$`), '').trim() || r.title }))
    .filter((r) => r.price != null && stores.includes(r.site));
  return { results: dedupe(tidy), error: tidy.length ? undefined : error };
}
