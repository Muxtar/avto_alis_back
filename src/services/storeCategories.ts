// MAĞAZA TİPLƏRİ — iki pillə: qrup (məs. «Elektronika») → konkret mağaza tipi («Telefon və telefon aksesuarları»).
// Obyekt öz tiplərini seçir, alıcı da sorğunu hansı tip mağazalara göndərəcəyini özü seçir.
// Qrupun adı da seçilə bilər — «bu qrupun hamısı» deməkdir (tiplər yaranmazdan əvvəlki obyektlər də belə saxlanılıb).
// Frontend-dəki lib/storeCategories.ts ilə eyni siyahıdır — dəyişəndə hər ikisini dəyişin. Adlar bazada saxlanılır.
export const STORE_GROUPS: { name: string; types: string[] }[] = [
  { name: 'Nəqliyyat', types: ['Avtosalon (minik avtomobilləri)', 'Motosiklet, moped və skuter', 'Yük maşını və avtobus', 'Xüsusi texnika (ekskavator, yükləyici)', 'Su nəqliyyatı'] },
  { name: 'Avtomobil ehtiyat hissələri', types: ['Avto ehtiyat hissələri', 'Şin və disk', 'Akkumulyator', 'Avto yağ və mayelər', 'Avto aksesuar və avtokimya', 'Avto səs və elektronika', 'Moto hissələri və geyimi'] },
  { name: 'Elektronika', types: ['Telefon və telefon aksesuarları', 'Kompüter və noutbuk', 'Televizor və audio', 'Foto və video texnika', 'Oyun konsolu və oyunlar', 'Smart saat və qadcetlər', 'Printer və ofis texnikası', 'Kamera və təhlükəsizlik sistemləri'] },
  { name: 'Məişət texnikası', types: ['İri məişət texnikası (soyuducu, paltaryuyan)', 'Kiçik məişət texnikası (tozsoran, ütü, blender)', 'Kondisioner, kombi və isitmə', 'Məişət texnikası hissələri'] },
  { name: 'Ev və bağ', types: ['Mebel', 'Xalça, pərdə və ev tekstili', 'Qab-qacaq və mətbəx ləvazimatı', 'İşıqlandırma və çilçıraq', 'Ev dekoru və hədiyyə', 'Məişət kimyası və təsərrüfat malları', 'Gül və bitki', 'Bağ alətləri və bağ mebeli'] },
  { name: 'Tikinti və təmir', types: ['Tikinti materialları', 'Elektrik və əl alətləri', 'Santexnika', 'Elektrik malları (kabel, rozetka)', 'Boya və divar kağızı', 'Kafel, laminat və döşəmə', 'Qapı və pəncərə', 'Metal, taxta və dam örtüyü'] },
  { name: 'Geyim və aksesuar', types: ['Qadın geyimi', 'Kişi geyimi', 'Ayaqqabı', 'Çanta və aksesuar', 'Saat və zərgərlik', 'Alt geyim və ev geyimi', 'İş və xüsusi geyim', 'Parça və tikiş ləvazimatı'] },
  { name: 'Gözəllik və sağlamlıq', types: ['Kosmetika və ətir', 'Saç və dırnaq ləvazimatı', 'Vitamin və idman qidası', 'Tibbi avadanlıq və ortopediya', 'Optika (eynək, linza)'] },
  { name: 'Uşaq aləmi', types: ['Uşaq geyimi və ayaqqabısı', 'Oyuncaq', 'Uşaq arabası və uşaq mebeli', 'Körpə qulluğu və qidası'] },
  { name: 'Hobbi və idman', types: ['İdman malları və trenajor', 'Velosiped və samokat', 'Ov, balıqçılıq və turizm ləvazimatı', 'Musiqi alətləri', 'Əl işi və kolleksiya'] },
  { name: 'Dəftərxana və ofis ləvazimatı', types: ['Dəftərxana ləvazimatı', 'Kitab mağazası', 'Ofis mebeli', 'Ticarət avadanlığı və qablaşdırma'] },
  { name: 'Heyvanlar', types: ['Ev heyvanları', 'Heyvan yemi və ləvazimatı', 'Akvarium və balıqlar'] },
  { name: 'Kənd təsərrüfatı', types: ['Kənd təsərrüfatı texnikası', 'Toxum, gübrə və bitki dərmanları', 'Mal-qara və quşlar', 'Mal-qara və quş yemi', 'Suvarma və istixana avadanlığı'] },
  { name: 'Ərzaq və qida məhsulları', types: ['Ərzaq mağazası və topdan ərzaq', 'Ət, toyuq və balıq', 'Meyvə və tərəvəz', 'Süd məhsulları', 'Şirniyyat və çörək', 'İçki, çay və qəhvə'] },
  { name: 'Daşınmaz əmlak', types: [] },
  { name: 'İş elanları', types: [] },
  { name: 'Xidmətlər', types: [] },
  { name: 'Turizm, istirahət və məkan', types: [] },
  { name: 'Digər', types: [] },
];

const PARENT = new Map(STORE_GROUPS.flatMap((g) => g.types.map((t) => [t, g.name] as [string, string])));
/** Tipin qrupu; qrupun öz adı verilsə, özünü qaytarır. */
export const storeGroupOf = (c: string): string => PARENT.get(c) || c;

/** Bütün keçərli dəyərlər: qrup adları + tiplər. */
export const STORE_CATEGORIES = STORE_GROUPS.flatMap((g) => [g.name, ...g.types]);
const VALID = new Set(STORE_CATEGORIES);

/** Bir sorğuda ən çox neçə mağaza tipi seçmək olar (hamıya göndərib satıcıları bezdirməsinlər). */
export const TENDER_MAX_CATEGORIES = 5;

/**
 * Bazada axtarış üçün uyğun gələn bütün dəyərlər:
 *   tip  → tipin özü + qrupu (bütün qrupu seçmiş mağaza da alsın);
 *   qrup → qrup + bütün tipləri.
 */
export function matchingCategories(list: string[]): string[] {
  const out = new Set<string>();
  for (const c of list) {
    out.add(c);
    const group = STORE_GROUPS.find((g) => g.name === c);
    if (group) group.types.forEach((t) => out.add(t));
    else out.add(storeGroupOf(c));
  }
  return [...out];
}

/** Gələn siyahıdan yalnız tanınan dəyərləri saxlayır (təkrarsız). Forma (multipart) ilə JSON sətri də gələ bilər. */
export function cleanStoreCategories(input: unknown): string[] {
  let list = input;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  if (!Array.isArray(list)) return [];
  const known = new Set(list.filter((x): x is string => typeof x === 'string' && VALID.has(x)));
  // Qrup bütöv seçilibsə, onun tiplərini ayrıca saxlamağa ehtiyac yoxdur.
  return [...known].filter((c) => storeGroupOf(c) === c || !known.has(storeGroupOf(c)));
}

export const STORE_CATEGORY_REQUIRED = 'Ən azı bir mağaza tipi seçin — sorğular bu tip üzrə göndərilir';
