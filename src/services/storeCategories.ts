// MAĞAZA KATEQORİYALARI — obyektin (mağazanın) fəaliyyət sahələri.
// Sorğu (tender) məhz bu kateqoriya üzrə mağazalara göndərilir, ona görə hər
// obyektdə ən azı biri seçilməlidir. Siyahı frontend-dəki lib/storeCategories.ts ilə eynidir.
export const STORE_CATEGORIES = [
  'Nəqliyyat', 'Avtomobil ehtiyat hissələri', 'Daşınmaz əmlak', 'Elektronika',
  'Məişət texnikası', 'Ev və bağ', 'Tikinti və təmir', 'Geyim və aksesuar',
  'Gözəllik və sağlamlıq', 'Uşaq aləmi', 'Hobbi və idman', 'Dəftərxana və ofis ləvazimatı',
  'Heyvanlar', 'Kənd təsərrüfatı', 'Ərzaq və qida məhsulları',
  'İş elanları', 'Xidmətlər', 'Turizm, istirahət və məkan', 'Digər',
];

/** Gələn siyahıdan yalnız tanınan kateqoriyaları saxlayır (təkrarsız). Forma (multipart) ilə JSON sətri də gələ bilər. */
export function cleanStoreCategories(input: unknown): string[] {
  let list = input;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  if (!Array.isArray(list)) return [];
  return Array.from(new Set(list.filter((x): x is string => typeof x === 'string' && STORE_CATEGORIES.includes(x))));
}

export const STORE_CATEGORY_REQUIRED = 'Ən azı bir mağaza kateqoriyası seçin — sorğular bu kateqoriya üzrə göndərilir';
