// İnternet axtarışının MƏNBƏ REYESTRİ — hər sahə (kateqoriya) üçün Azərbaycanın
// hansı saytlarında axtarılır. Yeni sayt əlavə etmək = bu fayla bir sətir.
//
// İki növ mənbə var:
//   • stores      — MAĞAZALAR (yeni mal, sabit qiymət). Nəticədə hər mağazadan BİR
//                   təklif (ən ucuz uyğun) çıxır və ucuzdan bahaya düzülür:
//                   "kontakt.az 2159 ₼ → irshad.az 2199 ₼ → ...".
//   • classifieds — ELAN saytları (yeni də, işlənmiş də ola bilər). Ayrı qrupda,
//                   yenə ucuzdan bahaya.
//
// Siyahıdakı hər sayt yoxlanılıb (2026-11-29): domen işləyir və Tavily indeksində
// konkret məhsul/elan səhifələri var. İşləməyən / indeksdə olmayanlar salınmayıb
// (optimal.az, zoomarket.az, usta.az, ustam.az, saloglu.az, maxi.az — indeks boş qayıdır;
// auto.az, ev10.az, libraff.az, aptekonline.az, avtopro.az — qiymət oxunmur;
// istore.az — satış yox, ALIŞ qiymətləridir; ucuztap.az — tap.az elanlarının surətidir).

export type SearchScope = 'electronics' | 'car' | 'realestate' | 'services' | 'agro' | 'home' | 'other';

export const SCOPES: SearchScope[] = ['electronics', 'car', 'realestate', 'services', 'agro', 'home', 'other'];

export function isScope(s: string): s is SearchScope {
  return (SCOPES as string[]).includes(s);
}

interface ScopeSources { stores: string[]; classifieds: string[] }

export const SOURCES: Record<SearchScope, ScopeSources> = {
  // Elektronika və məişət texnikası
  electronics: {
    stores: ['kontakt.az', 'irshad.az', 'bakuelectronics.az', 'soliton.az', 'smartelectronics.az',
      'mgstore.az', 'texnohome.az', 'bytelecom.az', 'birmarket.az'],
    classifieds: ['tap.az', 'lalafo.az'],
  },
  // Maşın və daşınmaz əmlak — öz xüsusi axtarış yolları var (shopScrapers / tavilyScopeListings).
  car: { stores: [], classifieds: ['turbo.az', 'tap.az', 'autonet.az'] },
  realestate: { stores: [], classifieds: ['bina.az', 'tap.az'] },
  // Xidmətlər (usta, təmir, daşınma ...)
  services: { stores: [], classifieds: ['ustalar.az', 'tap.az', 'lalafo.az'] },
  // Kənd təsərrüfatı (heyvan, texnika, toxum, gübrə ...)
  agro: { stores: [], classifieds: ['taya.az', 'tap.az', 'lalafo.az'] },
  // Ev və mebel
  home: { stores: ['embawood.az', 'birmarket.az'], classifieds: ['tap.az', 'lalafo.az'] },
  // Qalan hər şey
  // Ümumi mağazalar: bazar yeri, kitab, ərzaq/kosmetika. Hər mağaza ayrıca soruşulur —
  // sorğuya aid malı olmayan mağaza sadəcə boş qayıdır.
  other: { stores: ['birmarket.az', 'bazarstore.az', 'alinino.az', 'kitabevim.az', 'bakubookcenter.az'], classifieds: ['tap.az', 'lalafo.az'] },
};

const STORE_SET = new Set(Object.values(SOURCES).flatMap((s) => s.stores));
export function sourceType(site: string): 'store' | 'classified' {
  return STORE_SET.has(site) ? 'store' : 'classified';
}

// Saytın ÖZ axtarış səhifəsi (sorğu ilə). Tavily Extract ilə canlı açılır və içindəki
// məhsul kartları götürülür — indeksdən fərqli olaraq saytın bütün uyğun məhsulları
// və cari qiymətləri gəlir. Yalnız server tərəfdə render olunan (kartları HTML-də
// olan) səhifələr yararlıdır; yoxlanılıb işləyənlər:
export const SEARCH_PAGES: Record<string, (q: string) => string> = {
  'bakuelectronics.az': (q) => `https://www.bakuelectronics.az/axtaris-neticesi?name=${encodeURIComponent(q)}`,
  'texnohome.az': (q) => `https://texnohome.az/az/search?q=${encodeURIComponent(q)}`,
  'taya.az': (q) => `https://taya.az/search?q=${encodeURIComponent(q)}`,
};

// ── Sahənin sorğudan təyini ──────────────────────────────────────────────────
// İstifadəçi «İnternetdə axtar» basanda sahəni ÖZÜ seçmək məcburiyyətində deyil:
// sorğuya baxıb təyin edirik, istifadəçi istəsə dəyişir.
const fold = (s: string) => s.toLowerCase()
  .replace(/ə/g, 'e').replace(/ı/g, 'i').replace(/i̇/g, 'i').replace(/ö/g, 'o').replace(/ü/g, 'u')
  .replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g')
  .replace(/[^a-z0-9а-яё]+/g, ' ').trim();

// Söz siyahıları `fold`-dan keçmiş formadadır. 4+ hərfli açar söz başlanğıcı ilə də
// uyğun gəlir ("telefon" → "telefonu", "telefonlar"); qısa sözlər yalnız tam uyğunluqla.
const WORDS: Record<Exclude<SearchScope, 'car' | 'other'>, string[]> = {
  services: ['usta', 'ustasi', 'temir', 'xidmet', 'santexnik', 'elektrik', 'cilingir', 'dasinma', 'yukdasima', 'temizlik',
    'repetitor', 'kurs', 'tercume', 'evakuator', 'qurasdirilma', 'montaj', 'malyar', 'suvaq', 'kafel', 'laminat ustasi',
    'dezinfeksiya', 'bagban', 'daye', 'masaj', 'fotoqraf', 'ремонт', 'мастер', 'услуг'],
  electronics: ['iphone', 'ipad', 'macbook', 'airpods', 'samsung', 'galaxy', 'xiaomi', 'redmi', 'poco', 'huawei', 'honor',
    'oppo', 'realme', 'nokia', 'sony', 'lenovo', 'asus', 'acer', 'dell', 'hp', 'msi', 'lg', 'bosch', 'beko', 'indesit',
    'dyson', 'jbl', 'playstation', 'ps4', 'ps5', 'xbox', 'nintendo', 'telefon', 'smartfon', 'noutbuk', 'notebook', 'laptop',
    'komputer', 'kompyuter', 'monitor', 'printer', 'planset', 'tablet', 'televizor', 'tv', 'soyuducu', 'paltaryuyan',
    'qabyuyan', 'kondisioner', 'tozsoran', 'qulaqliq', 'qulaqciq', 'kamera', 'mikrodalga', 'kombi', 'qizdirici',
    'paltarqurudan', 'dondurucu', 'blender', 'utu', 'fen', 'smart saat', 'router', 'modem', 'powerbank', 'televizoru'],
  home: ['divan', 'mebel', 'skaf', 'dolab', 'carpayi', 'yataq', 'stol', 'stul', 'kreslo', 'komod', 'xalca', 'perde',
    'dosek', 'matras', 'guzgu', 'lustr', 'cilciraq', 'servant', 'qarderob', 'paltar dolabi', 'metbex desti'],
  agro: ['inek', 'qoyun', 'keci', 'quzu', 'dana', 'buzov', 'camis', 'toyuq', 'cuce', 'hinduska', 'ordek', 'dovsan',
    'at', 'ari', 'pətək', 'petek', 'traktor', 'kombayn', 'kotan', 'motoblok', 'toxum', 'gubre', 'ting', 'fidan',
    'sitil', 'saman', 'yonca', 'yem', 'istixana', 'heyvan', 'mal qara', 'bugda', 'arpa', 'kend teserrufati'],
  realestate: ['menzil', 'otaqli', 'torpaq', 'villa', 'yeni tikili', 'kohne tikili', 'heyet evi', 'bag evi', 'kupca',
    'kiraye ev', 'ev satilir', 'obyekt', 'ofis', 'qaraj', 'ev', 'квартир', 'дом'],
};
// Təyin sırası: xidmət sözü ən güclüdür ("kondisioner təmiri" → xidmət, elektronika yox);
// "ev telefonu" → elektronika ("ev" zəif siqnaldır, ona görə əmlak sonda yoxlanılır).
const ORDER: (keyof typeof WORDS)[] = ['services', 'electronics', 'home', 'agro', 'realestate'];
const STRONG_REALTY = ['menzil', 'otaqli', 'torpaq', 'villa', 'yeni tikili', 'kohne tikili', 'heyet evi', 'bag evi', 'kupca'];

function hasWord(text: string, words: string[]): boolean {
  return words.some((k) => {
    const key = fold(k);
    if (key.includes(' ')) return text.includes(' ' + key);
    const re = key.length >= 4 ? new RegExp(` ${key}`) : new RegExp(` ${key} `);
    return re.test(text);
  });
}

/** Sorğunun sahəsi (maşın xaric — onu çağıran `detectCar` ilə ayrıca yoxlayır). */
export function detectScope(q: string): Exclude<SearchScope, 'car'> {
  const text = ' ' + fold(q) + ' ';
  if (hasWord(text, WORDS.services)) return 'services';
  if (hasWord(text, STRONG_REALTY)) return 'realestate';
  for (const s of ORDER) if (hasWord(text, WORDS[s])) return s;
  return 'other';
}

export const CAR_WORDS = /(^|\s)(ma[sş][iı]n|avtomobil|avto|minik|sedan|cip)(\s|$)/i;
