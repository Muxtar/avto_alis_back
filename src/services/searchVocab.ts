// AXTARIŞ LÜĞƏTİ — yazı səhvinə dözümlü axtarış və «yazdıqca təklif».
//
// Problem: axtarış sözü HƏRFİ-HƏRFİNƏ tutuşdururdu — «samsung» tapılır, «samsunq»
// tapılmır. İnsanlar markanı eşitdiyi kimi yazır (samsunq, ayfon, şaomi, tayota).
//
// Həll: saytdakı elanlardan (başlıq, marka, model, kateqoriya) SÖZ LÜĞƏTİ yığılır
// (+ məşhur markaların sabit siyahısı). Yazılan söz lüğətdə yoxdursa, ona ən yaxın
// söz tapılır:
//   1) «səs açarı» eynidirsə (q≡g, w≡v, ə≡e, ş≡s, qoşa hərf ≡ tək) — samsunq ≡ samsung;
//   2) yoxsa 1 hərf fərqi (uzun sözdə 2) — samsumg → samsung, iphon → iphone.
// Lüğət yaddaşda saxlanılır və 10 dəqiqədən bir yenilənir — əlavə DB genişlənməsi
// (pg_trgm və s.) tələb etmir.

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// Sayt boş olsa da tanınmalı olan sözlər (markalar + ən çox axtarılan mallar).
// İnternet axtarışında düzəliş YALNIZ bu siyahıya görə aparılır — saytda olmayan
// mal internetdə ola bilər, ona görə sayt lüğəti orada əsas götürülmür.
const SEED = [
  // elektronika
  'samsung', 'galaxy', 'iphone', 'ipad', 'macbook', 'airpods', 'apple', 'xiaomi', 'redmi', 'poco', 'huawei', 'honor',
  'oppo', 'realme', 'nokia', 'sony', 'lenovo', 'asus', 'acer', 'dell', 'toshiba', 'philips', 'panasonic', 'bosch',
  'beko', 'indesit', 'electrolux', 'whirlpool', 'dyson', 'tefal', 'braun', 'canon', 'nikon', 'playstation', 'xbox',
  'nintendo', 'telefon', 'smartfon', 'noutbuk', 'notebook', 'laptop', 'kompüter', 'monitor', 'printer', 'planşet',
  'televizor', 'soyuducu', 'paltaryuyan', 'qabyuyan', 'kondisioner', 'tozsoran', 'qulaqlıq', 'kamera',
  // maşın
  'mercedes', 'toyota', 'hyundai', 'nissan', 'chevrolet', 'volkswagen', 'lexus', 'honda', 'mazda', 'mitsubishi',
  'opel', 'ford', 'audi', 'porsche', 'renault', 'peugeot', 'skoda', 'subaru', 'suzuki', 'tesla', 'jeep',
  'land', 'rover', 'range', 'lada', 'niva', 'prius', 'camry', 'corolla', 'elantra', 'sonata', 'tucson', 'polo', 'golf',
  // ev, geyim, digər
  'divan', 'mebel', 'şkaf', 'dolab', 'çarpayı', 'kreslo', 'xalça', 'pərdə', 'döşək', 'velosiped', 'skuter',
  'ayaqqabı', 'krossovka', 'kurtka', 'köynək', 'şalvar', 'çanta', 'ətir', 'kitab', 'oyuncaq', 'nike', 'adidas', 'puma',
];

// Eşidildiyi kimi yazılan, hərf fərqi ilə tutulmayan adlar (açar — `soundKey` formasında).
const ALIASES: Record<string, string> = {
  ayfon: 'iphone', aifon: 'iphone', ayfone: 'iphone', aypad: 'ipad', aypod: 'airpods', makbuk: 'macbook',
  saomi: 'xiaomi', syaomi: 'xiaomi', ksiaomi: 'xiaomi', huavey: 'huawei', xuavey: 'huawei',
  hunday: 'hyundai', hyunday: 'hyundai', xunday: 'hyundai', folksvagen: 'volkswagen', sevrolet: 'chevrolet',
  porse: 'porsche', pejo: 'peugeot', reno: 'renault', leksus: 'lexus', pleysteysn: 'playstation', pleysteyson: 'playstation',
  nayk: 'nike',
};

const CYR: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'j', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'c', ш: 's', щ: 's', ы: 'i',
  э: 'e', ю: 'u', я: 'a', ь: '', ъ: '',
};

/** «Səs açarı» — eyni səslənən yazılışlar eyni açara düşür (samsunq ≡ samsung). */
export function soundKey(word: string): string {
  return word.toLowerCase()
    .replace(/i̇/g, 'i')
    .replace(/[а-яё]/g, (c) => CYR[c] ?? c)
    .replace(/ə/g, 'e').replace(/ı/g, 'i').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g')
    .replace(/ph/g, 'f').replace(/q/g, 'g').replace(/w/g, 'v')
    .replace(/[^a-z0-9]/g, '')
    .replace(/(.)\1+/g, '$1');
}

/** Damerau–Levenshtein məsafəsi; `max`-dan böyükdürsə erkən dayanır (max+1 qaytarır). */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

interface Entry { word: string; key: string; freq: number }
interface Vocab { entries: Entry[]; words: Set<string> }

const tokenize = (s: string) => String(s || '').toLowerCase().replace(/i̇/g, 'i').split(/[^\p{L}\p{N}]+/u)
  .filter((w) => w.length >= 3 && !/^\d+$/.test(w));

function build(counts: Map<string, number>): Vocab {
  const entries = [...counts].map(([word, freq]) => ({ word, key: soundKey(word), freq })).filter((e) => e.key.length >= 3);
  return { entries, words: new Set(entries.map((e) => e.word)) };
}

const seedVocab = build(new Map(SEED.map((w) => [w, 1])));

const TTL = 10 * 60 * 1000;
let cache: { at: number; vocab: Vocab } | null = null;
let loading: Promise<Vocab> | null = null;

async function load(): Promise<Vocab> {
  const rows = await prisma.listing.findMany({
    where: { status: 'APPROVED' },
    select: { title: true, brand: true, model: true, category: true },
    orderBy: { id: 'desc' },
    take: 20000,
  });
  const counts = new Map<string, number>(SEED.map((w) => [w, 1]));
  for (const r of rows) {
    for (const w of new Set([r.title, r.brand, r.model, r.category].flatMap((t) => tokenize(t || '')))) {
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return build(counts);
}

/** Sayt lüğəti (elanlar + sabit siyahı). DB əlçatmazdırsa sabit siyahıya düşür. */
async function siteVocab(): Promise<Vocab> {
  if (cache && Date.now() - cache.at < TTL) return cache.vocab;
  if (!loading) {
    loading = load()
      .then((vocab) => { cache = { at: Date.now(), vocab }; return vocab; })
      .catch(() => cache?.vocab || seedVocab)
      .finally(() => { loading = null; });
  }
  // Köhnə lüğət varsa gözləmədən onu ver — yenisi arxa planda gəlir.
  return cache ? cache.vocab : loading;
}

/** Sözə lüğətdə ən yaxın söz; söz onsuz da tanınırsa (və ya yaxını yoxdursa) null. */
function nearest(word: string, vocab: Vocab): string | null {
  const w = word.toLowerCase();
  if (w.length < 4 || /\d/.test(w)) return null;                   // qısa söz və model kodu (a55, x5) düzəldilmir
  if (vocab.words.has(w)) return null;
  // Yazılmaqda olan söz (lüğətdəki sözün başlanğıcı) səhv sayılmır: «sams» → samsung.
  // Şəkilçili söz də səhv deyil: «telefonu», «kitablar» lüğətdəki sözlə BAŞLAYIR.
  for (const e of vocab.entries) {
    if (e.word.startsWith(w)) return null;
    if (e.word.length >= 4 && w.startsWith(e.word) && w.length - e.word.length <= 7) return null;
  }
  const key = soundKey(w);
  if (key.length < 3) return null;
  if (ALIASES[key]) return ALIASES[key];
  const max = key.length >= 9 ? 2 : key.length >= 5 ? 1 : 0;
  let best: Entry | null = null;
  let bestD = max + 1;
  for (const e of vocab.entries) {
    const d = e.key === key ? 0 : max > 0 ? distance(key, e.key, max) : max + 1;
    if (d < bestD || (d === bestD && best && e.freq > best.freq)) { best = e; bestD = d; }
  }
  return best && bestD <= max ? best.word : null;
}

function correctWith(query: string, vocab: Vocab): string | null {
  let changed = false;
  const out = String(query || '').trim().split(/\s+/).map((part) => {
    const fix = nearest(part.replace(/[^\p{L}\p{N}]+/gu, ''), vocab);
    if (!fix) return part;
    changed = true;
    return fix;
  });
  return changed ? out.join(' ') : null;
}

/** Sayt axtarışı üçün düzəliş: «samsunq a55» → «samsung a55». Düzəliş yoxdursa null. */
export async function correctQuery(query: string): Promise<string | null> {
  return correctWith(query, await siteVocab());
}

/** İnternet axtarışı üçün düzəliş — yalnız məşhur markalar/mallar siyahısına görə. */
export function correctQueryForWeb(query: string): string | null {
  return correctWith(query, seedVocab);
}

/**
 * Yazdıqca təklif: sorğunun SON sözü lüğətdəki sözlərlə tamamlanır (səhvə dözümlü),
 * əvvəlki sözlər düzəldilir. «samsunq» → ["samsung"], «iphone ortu» → ["iphone örtük"].
 */
export async function suggestTerms(query: string, limit = 6): Promise<string[]> {
  const parts = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!parts.length) return [];
  const vocab = await siteVocab();
  const last = parts[parts.length - 1];
  const head = parts.slice(0, -1).map((p) => nearest(p, vocab) || p);
  const key = soundKey(last);
  if (key.length < 2) return [];

  // 1) səs açarı ilə başlanğıc uyğunluğu («samsunq» → samsung, «tel» → telefon, televizor)
  let hits = vocab.entries.filter((e) => e.key.startsWith(key));
  // 2) heç nə yoxdursa — ən yaxın söz (hərf səhvi)
  if (!hits.length) {
    const fix = nearest(last, vocab);
    if (fix) hits = vocab.entries.filter((e) => e.word === fix);
  }
  const typed = parts.join(' ');
  const seen = new Set<string>();
  return hits
    .sort((a, b) => b.freq - a.freq || a.word.length - b.word.length)
    .map((e) => [...head, e.word].join(' '))
    .filter((s) => s !== typed && !seen.has(s) && seen.add(s))
    .slice(0, limit);
}
