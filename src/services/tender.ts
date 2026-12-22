// SORĞU / TƏKLİF (tender) məntiqi — saytın əsas axını.
//
//   BUY  : alıcı nə almaq istədiyini yazır və MAĞAZA KATEQORİYASINI seçir → şəhərdəki
//          (və ya bütün ölkədəki) həmin kateqoriyalı obyektlərə gedir → satıcılar qiymət və
//          şərtlərini (yeni/işlənmiş, zəmanət, çatdırılma, şəkil) yazır; bir-birini ANONİM görür.
//   SELL : şəxs malını başlanğıc qiymətlə satışa çıxarır → obyektində bu kateqoriyanı
//          «alıram» kimi seçmiş mağazalar və digər alıcılar qiymət verir.
//
// Vaxt bitəndə:
//   • 1 təklif varsa — o qazanır;
//   • 2+ təklif varsa — sahib İLK 3 təklifdən birini seçir (SELECTING, 2 saat);
//     seçməsə ən yaxşı qiymət (BUY — ən ucuz, SELL — ən baha) avtomatik qazanır.
//
// Qalibdən sonra:
//   • təklif satıcının ONLAYN (biznes) elanına bağlıdırsa — «qiymət təklifi» alış pəncərəsi
//     açılır, alıcı səbətdən alır (ödəniş, çatdırılma, komissiya adi sifariş axını ilə);
//   • əks halda — sayt daxili söhbət açılır (telefon nömrəsi göstərilmir); sahib sonda
//     «baş tutdu» / «qalib imtina etdi» deyir. İmtina edən tərəfə xəbərdarlıq (strike) yazılır,
//     qalan təkliflər yenidən seçimə çıxır.
import { PrismaClient, Prisma } from '@prisma/client';
import { pushLive } from './live';
import { emitToUser, isUserOnline } from './callSignaling';
import { openBuyWindow, isOnlineListing, OFFER_BUY_WINDOW_HOURS } from './priceOffer';
import { publicListingWhere } from './listingVisibility';
import { matchingCategories } from './storeCategories';

const prisma = new PrismaClient();
const MIN = 60 * 1000;
const H = 60 * MIN;

// Müddət (dəqiqə): saytda hazır seçimlər — 1 saat, 4 saat, 1 gün, 3 gün.
export const TENDER_MIN_MINUTES = 10;
export const TENDER_MAX_MINUTES = 7 * 24 * 60;
export const TENDER_DEFAULT_MINUTES = 4 * 60;
/** «90» → «1 saat 30 dəq», «2880» → «2 gün». */
export function durationLabel(min: number): string {
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = min % 60;
  return [d ? `${d} gün` : '', h ? `${h} saat` : '', m ? `${m} dəq` : ''].filter(Boolean).join(' ') || '0 dəq';
}
export const TENDER_MAX_OPEN = 5;                     // bir istifadəçinin eyni anda açıq sorğu sayı
export const TENDER_SNIPE_MINUTES = 5;                // son N dəqiqədə təklif gəlsə vaxt uzanır
export const TENDER_MAX_EXTENSIONS = 12;
export const TENDER_MIN_STEP = 1;                     // öz təklifini dəyişəndə minimum addım (₼)
export const TENDER_SELECT_HOURS = 2;                 // vaxt bitəndən sonra sahibin seçim müddəti
export const TENDER_SELECT_TOP = 3;                   // sahib ilk neçə təklifdən seçir
export const TENDER_REMIND_MINUTES = 30;              // bitməyə N dəqiqə qalmış xatırlatma
export const TENDER_AUTO_RULES_MAX = 30;               // bir satıcının avto-təklif qaydalarının sayı
export const TENDER_AUTO_STEP = 10;                    // avto-təklifin standart addımı (₼)
export const TENDER_MAX_QUESTIONS = 3;                // bir şəxsin bir sorğuya verə biləcəyi sual sayı

export type TenderKind = 'BUY' | 'SELL';
export const BID_WARRANTIES = ['OFFICIAL', 'STORE', 'NONE'];

async function notify(userId: number, title: string, body: string, link: string) {
  await prisma.notification.create({ data: { userId, type: 'INQUIRY', title, body, link } }).catch(() => {});
  pushLive(userId, { kind: 'notification', toast: title, tone: 'info' });
}
async function notifyMany(userIds: number[], title: string, body: string, link: string) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return;
  await prisma.notification.createMany({ data: ids.map((userId) => ({ userId, type: 'INQUIRY', title, body, link })) }).catch(() => {});
  pushLive(ids, { kind: 'notification', toast: title, tone: 'info' });
}

/** Tenderin açıq səhifəsi dəyişdi — baxan tərəflərin ekranı özü yenilənsin. */
function ping(userIds: number[], tenderId: number) {
  for (const id of new Set(userIds)) emitToUser(id, 'tender:update', { id: tenderId, at: Date.now() });
}

const ci = (v: string): Prisma.StringFilter => ({ equals: v, mode: 'insensitive' });

// ── OBYEKT ÜZRƏ HƏDƏFLƏMƏ ──
// Hər obyektdə iki siyahı var: activityAreas — «satıram» (alış sorğuları bura gəlir),
// buyAreas — «alıram» (satılan mallar haqqında xəbər gəlir). Başqa hədəfləmə yolu yoxdur.
type AreaField = 'activityAreas' | 'buyAreas';
/** Sorğunun mağaza tipləri (köhnə sorğularda yalnız `category` var). */
export const tenderCategories = (t: { category: string; categories?: string[] | null }): string[] => (t.categories?.length ? t.categories : [t.category]);
const areaWhere = (field: AreaField, categories: string[]) => ({ [field]: { hasSome: matchingCategories(categories) } }) as { activityAreas?: Prisma.StringNullableListFilter };
const liveBusiness = { isActive: true, deletedAt: null, status: 'APPROVED' as const };
const staffRight = (field: AreaField) => (field === 'activityAreas' ? { canSell: true } : { canBuy: true });

/** Bu tiplərdən ən azı birində obyekti olanlar: mağaza sahibləri, onların işçiləri və təsdiqli şəxsi obyekt sahibləri. */
export async function objectUsers(field: AreaField, categories: string[], city?: string | null): Promise<number[]> {
  const ids = new Set<number>();
  const place = city ? { city: ci(city) } : {};
  const objects = await prisma.businessObject.findMany({
    where: { isActive: true, deletedAt: null, ...areaWhere(field, categories), ...place, business: liveBusiness },
    select: { id: true, businessId: true, business: { select: { userId: true } } },
    take: 1000,
  });
  for (const o of objects) ids.add(o.business.userId);
  if (objects.length) {
    // Sorğu yalnız sahibə yox, həmin obyektin (və ya bütün biznesin) işçilərinə də gedir.
    const staff = await prisma.businessMember.findMany({
      where: {
        status: 'ACTIVE', ...staffRight(field),
        OR: [{ objectId: { in: objects.map((o) => o.id) } }, { objectId: null, businessId: { in: [...new Set(objects.map((o) => o.businessId))] } }],
      },
      select: { userId: true },
      take: 2000,
    });
    for (const m of staff) ids.add(m.userId);
  }
  const personal = await prisma.personalObject.findMany({
    where: { isActive: true, status: 'APPROVED', ...areaWhere(field, categories), ...place },
    select: { userId: true },
    take: 1000,
  });
  for (const p of personal) ids.add(p.userId);
  return [...ids];
}

// ── OBYEKT SEÇİMİ ── sorğunu göndərən uyğun obyektləri siyahıda və xəritədə görür, istədiklərini işarələyir.
// Açar: «b12» — biznes obyekti, «p5» — şəxsi obyekt. Şəxsi obyektin ünvanı və koordinatı QAYTARILMIR.
export const TENDER_MAX_PICKED = 50;
export interface PickObject {
  key: string; name: string; city: string; address: string | null;
  latitude: number | null; longitude: number | null; areas: string[]; personal: boolean;
}
const parseKeys = (keys: string[]) => ({
  b: [...new Set(keys.filter((k) => /^b\d+$/.test(k)).map((k) => parseInt(k.slice(1), 10)))],
  p: [...new Set(keys.filter((k) => /^p\d+$/.test(k)).map((k) => parseInt(k.slice(1), 10)))],
});

/** Sorğuya uyğun obyektlər: seçilmiş tiplər üzrə və/və ya ad üzrə axtarış (məs. «aptek»), seçilmiş şəhərdə. */
export async function pickableObjects(kind: string, categories: string[], city: string | null, q: string, exceptUserId: number | null): Promise<PickObject[]> {
  const field: AreaField = kind === 'BUY' ? 'activityAreas' : 'buyAreas';
  const words = foldText(q).split(' ').filter((w) => w.length >= 2);
  if (!categories.length && !words.length) return [];
  const area = categories.length ? areaWhere(field, categories) : {};
  const place = city ? { city: ci(city) } : {};
  const [objects, personal] = await Promise.all([
    prisma.businessObject.findMany({
      where: { isActive: true, deletedAt: null, ...area, ...place, business: exceptUserId ? { ...liveBusiness, userId: { not: exceptUserId } } : liveBusiness },
      select: { id: true, name: true, city: true, address: true, latitude: true, longitude: true, activityAreas: true, buyAreas: true },
      orderBy: { id: 'desc' }, take: 400,
    }),
    prisma.personalObject.findMany({
      where: { isActive: true, status: 'APPROVED', ...area, ...place, ...(exceptUserId ? { userId: { not: exceptUserId } } : {}) },
      select: { id: true, name: true, city: true, activityAreas: true, buyAreas: true },
      orderBy: { id: 'desc' }, take: 200,
    }),
  ]);
  const rows: PickObject[] = [
    ...objects.map((o) => ({ key: `b${o.id}`, name: o.name, city: o.city || '', address: o.address || null, latitude: o.latitude, longitude: o.longitude, areas: (o as any)[field] as string[], personal: false })),
    ...personal.map((o) => ({ key: `p${o.id}`, name: o.name, city: o.city || '', address: null, latitude: null, longitude: null, areas: (o as any)[field] as string[], personal: true })),
  ];
  const hit = words.length
    ? rows.filter((r) => { const text = foldText(`${r.name} ${(r.areas || []).join(' ')}`); return words.every((w) => text.includes(w)); })
    : rows;
  return hit.slice(0, 200);
}

/** İşarələnmiş obyektlərin sahibləri və işçiləri (yalnız aktiv, təsdiqli obyektlər). */
export async function usersOfObjects(field: AreaField, keys: string[]): Promise<number[]> {
  const { b, p } = parseKeys(keys.slice(0, TENDER_MAX_PICKED));
  const ids = new Set<number>();
  if (b.length) {
    const objects = await prisma.businessObject.findMany({
      where: { id: { in: b }, isActive: true, deletedAt: null, business: liveBusiness },
      select: { id: true, businessId: true, business: { select: { userId: true } } },
    });
    for (const o of objects) ids.add(o.business.userId);
    if (objects.length) {
      const staff = await prisma.businessMember.findMany({
        where: {
          status: 'ACTIVE', ...staffRight(field),
          OR: [{ objectId: { in: objects.map((o) => o.id) } }, { objectId: null, businessId: { in: [...new Set(objects.map((o) => o.businessId))] } }],
        },
        select: { userId: true }, take: 2000,
      });
      for (const m of staff) ids.add(m.userId);
    }
  }
  if (p.length) {
    const personal = await prisma.personalObject.findMany({ where: { id: { in: p }, isActive: true, status: 'APPROVED' }, select: { userId: true } });
    for (const o of personal) ids.add(o.userId);
  }
  return [...ids];
}

/** İstifadəçinin bu kateqoriyada obyekti varmı (sahib, işçi və ya təsdiqli şəxsi obyekt). */
export async function hasObjectFor(userId: number, field: AreaField, categories: string[]): Promise<boolean> {
  const area = areaWhere(field, categories);
  const [own, personal] = await Promise.all([
    prisma.businessObject.count({ where: { isActive: true, deletedAt: null, ...area, business: { ...liveBusiness, userId } } }),
    prisma.personalObject.count({ where: { userId, isActive: true, status: 'APPROVED', ...area } }),
  ]);
  if (own || personal) return true;
  const mems = await prisma.businessMember.findMany({ where: { userId, status: 'ACTIVE', ...staffRight(field) }, select: { businessId: true, objectId: true } });
  if (!mems.length) return false;
  const n = await prisma.businessObject.count({
    where: { isActive: true, deletedAt: null, ...area, business: liveBusiness, OR: mems.map((m) => (m.objectId ? { id: m.objectId } : { businessId: m.businessId })) },
  });
  return n > 0;
}

/** Sorğu kimə göndərilir. */
export async function findTargets(t: { kind: string; category: string; categories?: string[]; city: string; countrywide?: boolean; ownerId: number }): Promise<number[]> {
  const ids = t.kind === 'BUY'
    ? await objectUsers('activityAreas', tenderCategories(t), t.countrywide ? null : t.city)
    : await objectUsers('buyAreas', tenderCategories(t), null);   // SELL: şəhər məhdudiyyəti yoxdur
  return ids.filter((id) => id !== t.ownerId);
}

/** Göndərməzdən əvvəl: bu sorğu neçə obyekt sahibinə çatacaq (şəhərdə və bütün ölkədə). */
export async function tenderReach(kind: string, categories: string[], city: string, exceptId: number | null) {
  const field: AreaField = kind === 'BUY' ? 'activityAreas' : 'buyAreas';
  const [inCity, all] = await Promise.all([objectUsers(field, categories, city), objectUsers(field, categories, null)]);
  const n = (ids: number[]) => ids.filter((id) => id !== exceptId).length;
  return { city: n(inCity), country: n(all) };
}

/** Etibar göstəricisi: neçə sövdələşməni tamamlayıb, neçəsində sözünü tutmayıb. */
export async function trustOf(userIds: number[]): Promise<Map<number, { done: number; strikes: number }>> {
  const ids = [...new Set(userIds)];
  const out = new Map<number, { done: number; strikes: number }>();
  if (!ids.length) return out;
  const [users, owned, won] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, tenderStrikes: true } }),
    prisma.tender.groupBy({ by: ['ownerId'], where: { ownerId: { in: ids }, status: 'COMPLETED' }, _count: { _all: true } }),
    prisma.tenderBid.groupBy({ by: ['bidderId'], where: { bidderId: { in: ids }, status: 'WON', tender: { status: 'COMPLETED' } }, _count: { _all: true } }),
  ]);
  for (const u of users) out.set(u.id, { done: 0, strikes: u.tenderStrikes });
  for (const o of owned) { const r = out.get(o.ownerId); if (r) r.done += o._count._all; }
  for (const w of won) { const r = out.get(w.bidderId); if (r) r.done += w._count._all; }
  return out;
}

export async function createTender(ownerId: number, d: {
  kind: TenderKind; title: string; categories: string[]; condition: string; details?: string | null;
  quantity: number; city: string; countrywide?: boolean; askPrice?: number | null; images?: string[]; durationMinutes: number;
  /** BUY üçün: PURCHASE (alış) | BOOKING (bron) | RESERVE (rezerv). */
  purpose?: string; wantedAt?: Date | null; people?: number | null;
  /** İşarələnmiş obyektlər («b12», «p5»). Boşdursa sorğu seçilmiş tiplərdəki bütün obyektlərə gedir. */
  objectKeys?: string[];
}) {
  const open = await prisma.tender.count({ where: { ownerId, status: { in: ['OPEN', 'SELECTING'] } } });
  if (open >= TENDER_MAX_OPEN) throw new Error(`Eyni anda ən çox ${TENDER_MAX_OPEN} açıq sorğunuz ola bilər`);
  const tender = await prisma.tender.create({
    data: {
      kind: d.kind, ownerId, title: d.title, category: d.categories[0], categories: d.categories, condition: d.condition, details: d.details || null,
      quantity: d.quantity, city: d.city, countrywide: d.kind === 'BUY' && !!d.countrywide,
      purpose: d.kind === 'BUY' && (d.purpose === 'BOOKING' || d.purpose === 'RESERVE') ? d.purpose : 'PURCHASE', wantedAt: d.kind === 'BUY' ? d.wantedAt ?? null : null, people: d.kind === 'BUY' && d.purpose === 'BOOKING' ? d.people ?? null : null, askPrice: d.askPrice ?? null, images: d.images || [],
      // `durationHours` köhnə sahədir (tam saat) — dəqiq müddət endsAt-dadır.
      durationHours: Math.max(1, Math.round(d.durationMinutes / 60)), endsAt: new Date(Date.now() + d.durationMinutes * MIN),
    },
  });
  const picked = d.objectKeys?.length
    ? (await usersOfObjects(d.kind === 'BUY' ? 'activityAreas' : 'buyAreas', d.objectKeys)).filter((id) => id !== ownerId)
    : null;
  // İşarələnmişlərin heç biri artıq aktiv deyilsə, sorğu boşa getməsin — adi hədəfləməyə qayıdır.
  const targets = picked?.length ? picked : await findTargets(tender);
  if (targets.length) {
    await prisma.tenderTarget.createMany({ data: targets.map((userId) => ({ tenderId: tender.id, userId })), skipDuplicates: true });
    const title = d.kind !== 'BUY' ? `Satışda: «${d.title}»` : tender.purpose === 'BOOKING' ? `Yeni bron sorğusu: «${d.title}»` : tender.purpose === 'RESERVE' ? `Yeni rezerv sorğusu: «${d.title}»` : `Yeni alış sorğusu: «${d.title}»`;
    const where = tender.countrywide ? `${d.city} · bütün ölkə, çatdırılma ilə` : d.city;
    const body = d.kind === 'BUY'
      ? `${where} · ${d.categories.join(', ')} · ${d.quantity} ədəd. Qiymət və şərtlərinizi ${durationLabel(d.durationMinutes)} ərzində yazın.`
      : `${where} · ${d.categories.join(', ')} · başlanğıc qiymət ${d.askPrice} ₼. ${durationLabel(d.durationMinutes)} ərzində təklif verin.`;
    await notifyMany(targets, title, body, `/sorgu/${tender.id}`);
    // Avto-təklif qaydası olan satıcılar üçün sistem dərhal təklif verir.
    if (d.kind === 'BUY') await autoBidOnCreate(tender, targets).catch((e) => console.error('[tender] auto', tender.id, e?.message));
  }
  return { tender, targetCount: targets.length };
}

/** Bitmiş sorğunu eyni şərtlərlə yenidən göndər. */
export async function repeatTender(tenderId: number, ownerId: number) {
  const t = await prisma.tender.findUnique({ where: { id: tenderId } });
  if (!t || t.ownerId !== ownerId) throw new Error('Sorğu tapılmadı');
  if (['OPEN', 'SELECTING', 'AWARDED'].includes(t.status)) throw new Error('Bu sorğu hələ bağlanmayıb');
  const minutes = Math.min(TENDER_MAX_MINUTES, Math.max(TENDER_MIN_MINUTES, t.durationHours * 60));
  return createTender(ownerId, {
    kind: t.kind as TenderKind, title: t.title, categories: tenderCategories(t), condition: t.condition, details: t.details,
    quantity: t.quantity, city: t.city, countrywide: t.countrywide, askPrice: t.askPrice, images: t.images, durationMinutes: minutes,
    purpose: t.purpose, wantedAt: t.wantedAt && t.wantedAt.getTime() > Date.now() ? t.wantedAt : null, people: t.people,
  });
}

/** Sıralama: BUY — ucuzdan bahaya, SELL — bahadan ucuza; bərabərlikdə əvvəl verən. */
export function rankBids<T extends { price: number; updatedAt: Date }>(kind: string, bids: T[]): T[] {
  return [...bids].sort((a, b) => (kind === 'BUY' ? a.price - b.price : b.price - a.price) || a.updatedAt.getTime() - b.updatedAt.getTime());
}

export async function placeBid(tenderId: number, bidderId: number, d: {
  price: number; message?: string | null; listingId?: number | null;
  condition?: string | null; warranty?: string | null; delivery?: boolean; images?: string[];
  autoMin?: number | null; autoStep?: number | null;   // avto-endirmə: minimuma qədər sistem özü endirir
}) {
  const tender = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: { where: { status: 'ACTIVE' } } } });
  if (!tender) throw new Error('Sorğu tapılmadı');
  if (tender.ownerId === bidderId) throw new Error('Öz sorğunuza təklif verə bilməzsiniz');
  if (await prisma.tenderJoin.count({ where: { tenderId, userId: bidderId } })) throw new Error('Bu sorğuya alıcı kimi qoşulmusunuz — təklif verə bilməzsiniz');
  if (tender.status !== 'OPEN' || tender.endsAt <= new Date()) throw new Error('Bu sorğunun vaxtı bitib');
  const price = Math.round(Number(d.price) * 100) / 100;
  if (!Number.isFinite(price) || price <= 0) throw new Error('Qiymət düzgün deyil');

  const mine = await prisma.tenderBid.findUnique({ where: { tenderId_bidderId: { tenderId, bidderId } } });
  // Təklifin şərtləri yalnız BUY sorğusunda (təklif verən — satıcıdır) doldurulur.
  let condition: string | null = null, warranty: string | null = null, delivery = false;
  if (tender.kind === 'BUY') {
    // Satan tərəfin bu mağaza kateqoriyasında obyekti olmalıdır (mağaza, işçi və ya təsdiqli şəxsi obyekt).
    if (!(await hasObjectFor(bidderId, 'activityAreas', tenderCategories(tender)))) {
      throw Object.assign(new Error(`Təklif vermək üçün «${tenderCategories(tender).join('», «')}» tipində obyektiniz olmalıdır (mağaza və ya təsdiqlənmiş şəxsi obyekt)`), { needsObject: true });
    }
    condition = String(d.condition || '').toUpperCase();
    if (condition !== 'NEW' && condition !== 'USED') throw new Error('Məhsulun vəziyyətini seçin: yeni və ya işlənmiş');
    if (tender.condition !== 'ANY' && condition !== tender.condition) throw new Error(tender.condition === 'NEW' ? 'Alıcı yalnız yeni məhsul istəyir' : 'Alıcı işlənmiş məhsul istəyir');
    warranty = String(d.warranty || 'NONE').toUpperCase();
    if (!BID_WARRANTIES.includes(warranty)) warranty = 'NONE';
    delivery = !!d.delivery;
    if (tender.askPrice && price > tender.askPrice) throw new Error(`Alıcının maksimum büdcəsi ${tender.askPrice} ₼-dır`);
    if (mine && mine.status === 'ACTIVE' && price > mine.price - TENDER_MIN_STEP && price !== mine.price) throw new Error(`Yeni qiymət əvvəlkindən ən azı ${TENDER_MIN_STEP} ₼ ucuz olmalıdır (hazırda ${mine.price} ₼)`);
  } else {
    if (tender.askPrice && price < tender.askPrice) throw new Error(`Başlanğıc qiymət ${tender.askPrice} ₼-dır — ondan aşağı təklif olmaz`);
    if (mine && mine.status === 'ACTIVE' && price < mine.price + TENDER_MIN_STEP && price !== mine.price) throw new Error(`Yeni qiymət əvvəlkindən ən azı ${TENDER_MIN_STEP} ₼ yüksək olmalıdır (hazırda ${mine.price} ₼)`);
  }

  // BUY: satıcı öz elanını bağlaya bilər — onda alış saytda onlayn tamamlanır.
  let listingId: number | null = null;
  if (tender.kind === 'BUY' && d.listingId) {
    const l = await prisma.listing.findFirst({ where: { id: Number(d.listingId), userId: bidderId, ...publicListingWhere() }, select: { id: true } });
    if (!l) throw new Error('Seçilən elan tapılmadı və ya saytda aktiv deyil');
    listingId = l.id;
  }

  const prevLeader = rankBids(tender.kind, tender.bids)[0];
  const message = d.message ? String(d.message).trim().slice(0, 500) : null;
  // Yeni şəkil göndərilməyibsə, əvvəlkilər qalır.
  const images = d.images?.length ? d.images.slice(0, 3) : mine?.images || [];
  // Avto-endirmə yalnız BUY sorğusunda (satıcı tərəfi): minimum qiymətdən aşağı düşmür.
  let autoMin: number | null = null, autoStep: number | null = null;
  if (tender.kind === 'BUY' && d.autoMin != null && Number(d.autoMin) > 0) {
    autoMin = Math.round(Number(d.autoMin) * 100) / 100;
    if (!Number.isFinite(autoMin) || autoMin > price) throw new Error('Minimum qiymət təklif etdiyiniz qiymətdən yuxarı ola bilməz');
    autoStep = Math.max(TENDER_MIN_STEP, Math.round((Number(d.autoStep) || TENDER_AUTO_STEP) * 100) / 100);
  }
  const data = { price, message, listingId, condition, warranty, delivery, images, autoMin, autoStep };
  const bid = mine
    ? await prisma.tenderBid.update({ where: { id: mine.id }, data: { ...data, status: 'ACTIVE' } })
    : await prisma.tenderBid.create({ data: { ...data, tenderId, bidderId } });

  // Son dəqiqə qaydası: bitməyə az qalıb və təklif gəlib — vaxt uzanır ki, rəqiblər cavab verə bilsin.
  const left = tender.endsAt.getTime() - Date.now();
  let endsAt = tender.endsAt;
  if (left < TENDER_SNIPE_MINUTES * MIN && tender.extendedCount < TENDER_MAX_EXTENSIONS) {
    endsAt = new Date(Date.now() + TENDER_SNIPE_MINUTES * MIN);
    await prisma.tender.update({ where: { id: tenderId }, data: { endsAt, extendedCount: { increment: 1 } } });
  }
  await prisma.tenderTarget.updateMany({ where: { tenderId, userId: bidderId }, data: { seen: true } });

  // Sahibinə və geridə qalan əvvəlki liderə xəbər.
  const leader = rankBids(tender.kind, [...tender.bids.filter((b) => b.bidderId !== bidderId), bid])[0];
  await notify(tender.ownerId, `Yeni təklif: ${price} ₼ — «${tender.title}»`, tender.kind === 'BUY' ? 'Sorğunuza yeni qiymət təklifi gəldi.' : 'Malınıza yeni qiymət təklifi gəldi.', `/sorgu/${tenderId}`);
  if (prevLeader && prevLeader.bidderId !== bidderId && leader.id === bid.id) {
    await notify(prevLeader.bidderId, `Təklifiniz geridə qaldı — «${tender.title}»`, tender.kind === 'BUY' ? `Rəqib ${price} ₼ təklif etdi. Önə keçmək üçün qiyməti endirin.` : `Rəqib ${price} ₼ təklif etdi. Önə keçmək üçün qiyməti artırın.`, `/sorgu/${tenderId}`);
  }
  ping([tender.ownerId, ...tender.bids.map((b) => b.bidderId), bidderId], tenderId);
  // Rəqiblərin (və ya özünün) avto-təklifi varsa, sistem qiymətləri minimumlara qədər endirir.
  if (tender.kind === 'BUY') await resolveAutoBids(tenderId).catch((e) => console.error('[tender] auto', tenderId, e?.message));
  return { bid, endsAt };
}

// ── AVTO-TƏKLİF ──
// Satıcı qiymət aralığı qoyur: normal qiymət (ilk təklif) və minimum. Rəqib daha ucuz təklif
// verəndə sistem onun təklifini rəqibdən bir addım ucuz edir, amma minimumdan aşağı düşmür.
// Məs. normal 2400, minimum 2200, addım 50: rəqib 2300 verir → sistem 2250 yazır; daha ucuz
// təklif gəlməsə, 2250-yə satılır. Rəqib 2200-dən aşağı düşsə, sistem dayanır.
const r2 = (n: number) => Math.round(n * 100) / 100;
/** Müqayisə üçün sadələşdirmə: kiçik hərf, Azərbaycan hərfləri latın qarşılığına («Qırmızı» = «qirmizi»). */
export function foldText(s: string): string {
  const map: Record<string, string> = { ə: 'e', ı: 'i', ö: 'o', ü: 'u', ş: 's', ç: 'c', ğ: 'g' };
  return String(s || '').replace(/[İI]/g, 'i').toLowerCase().replace(/[əıöüşçğ]/g, (c) => map[c]).replace(/[^a-z0-9а-яё]+/g, ' ').trim();
}
/** Qaydanın bütün açar sözləri sorğunun adında və ya qeydində varmı. Rəqəmlər tam, sözlər əvvəldən uyğun gəlməlidir. */
export function ruleMatches(keywords: string, text: string): boolean {
  const words = foldText(keywords).split(' ').filter(Boolean);
  if (!words.length) return false;
  const hay = ` ${foldText(text)} `;
  return words.every((w) => (/^\d+$/.test(w) ? hay.includes(` ${w} `) : hay.includes(` ${w}`)));
}

/** Yeni alış sorğusu: avto-təklif qaydası uyğun gələn satıcılar üçün sistem təklif verir. */
async function autoBidOnCreate(t: { id: number; title: string; details: string | null; category: string; categories: string[]; condition: string; askPrice: number | null; ownerId: number }, targets: number[]) {
  const rules = await prisma.tenderAutoRule.findMany({ where: { isActive: true, category: { in: matchingCategories(tenderCategories(t)) }, userId: { in: targets } }, orderBy: { id: 'asc' } });
  if (!rules.length) return;
  const text = `${t.title} ${t.details || ''}`;
  const picked = new Map<number, typeof rules[number]>();
  for (const r of rules) {
    if (!ruleMatches(r.keywords, text)) continue;
    if (t.condition !== 'ANY' && r.condition !== t.condition) continue;
    if (t.askPrice && t.askPrice < r.minPrice) continue;                 // alıcının büdcəsi minimumdan aşağıdır
    const prev = picked.get(r.userId);
    // Bir satıcının bir neçə qaydası uyğundursa — ən dəqiqi (ən çox açar sözü olan).
    if (!prev || foldText(r.keywords).split(' ').length > foldText(prev.keywords).split(' ').length) picked.set(r.userId, r);
  }
  for (const r of picked.values()) {
    const price = r2(t.askPrice ? Math.min(r.startPrice, t.askPrice) : r.startPrice);
    const made = await prisma.tenderBid.create({
      data: { tenderId: t.id, bidderId: r.userId, price, message: r.message, condition: r.condition, warranty: r.warranty, delivery: r.delivery, autoMin: r.minPrice, autoStep: r.step },
    }).catch(() => null);
    if (!made) continue;
    await prisma.tenderAutoRule.update({ where: { id: r.id }, data: { usedCount: { increment: 1 } } }).catch(() => {});
    await prisma.tenderTarget.updateMany({ where: { tenderId: t.id, userId: r.userId }, data: { seen: true } });
    await notify(r.userId, `Avto-təklif verildi: ${price} ₼ — «${t.title}»`, `«${r.keywords}» qaydanıza uyğun sorğu gəldi. Sistem ${r.minPrice} ₼-ə qədər özü endirəcək.`, `/sorgu/${t.id}`);
  }
  if (!picked.size) return;
  await notify(t.ownerId, `${picked.size} təklif gəldi — «${t.title}»`, 'Sorğunuza ilk qiymət təklifləri gəldi.', `/sorgu/${t.id}`);
  await resolveAutoBids(t.id);
}

/** Avto-təklifləri bir-biri və əl ilə verilən təkliflərlə yarışdır: hər biri minimumuna qədər enir. */
export async function resolveAutoBids(tenderId: number) {
  const t = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: { where: { status: 'ACTIVE' } } } });
  if (!t || t.kind !== 'BUY' || t.status !== 'OPEN' || t.endsAt <= new Date() || !t.bids.some((b) => b.autoMin != null)) return;
  // Yaddaşda oynat, sonda yalnız dəyişənləri yaz.
  const sim = t.bids.map((b) => ({ id: b.id, bidderId: b.bidderId, price: b.price, min: b.autoMin, step: b.autoStep || TENDER_AUTO_STEP, ord: b.updatedAt.getTime() }));
  const order = () => [...sim].sort((a, b) => a.price - b.price || a.ord - b.ord);
  const firstLeader = order()[0];
  const changed = new Set<number>();
  let tick = Date.now();
  for (let i = 0; i < 20000; i++) {
    const ranked = order();
    const leader = ranked[0];
    // Geridə qalan və hələ enə bilən avto-təklif.
    const cand = ranked.find((b) => b.id !== leader.id && b.min != null && b.min < leader.price);
    if (!cand) break;
    cand.price = Math.max(cand.min!, r2(leader.price - cand.step));
    cand.ord = ++tick;
    changed.add(cand.id);
  }
  // Önə keçə bilməyən avto-təkliflər də minimumlarına enir — ilk 3-lük və ehtiyat sıra düzgün olsun.
  const top = order()[0];
  for (const b of sim) {
    if (b.id !== top.id && b.min != null && b.price > b.min) { b.price = b.min; b.ord = ++tick; changed.add(b.id); }
  }
  if (!changed.size) return;
  for (const b of sim.filter((x) => changed.has(x.id)).sort((a, b) => a.ord - b.ord)) {
    await prisma.tenderBid.update({ where: { id: b.id }, data: { price: b.price } });
  }
  // Son dəqiqədə qiymət dəyişibsə, vaxt uzanır ki, rəqiblər cavab verə bilsin.
  if (t.endsAt.getTime() - Date.now() < TENDER_SNIPE_MINUTES * MIN && t.extendedCount < TENDER_MAX_EXTENSIONS) {
    await prisma.tender.update({ where: { id: tenderId }, data: { endsAt: new Date(Date.now() + TENDER_SNIPE_MINUTES * MIN), extendedCount: { increment: 1 } } });
  }
  const link = `/sorgu/${tenderId}`;
  const leader = order()[0];
  for (const b of sim.filter((x) => changed.has(x.id))) {
    const lead = b.id === leader.id;
    await notify(b.bidderId, `Avto-təklif: ${b.price} ₼ — «${t.title}»`,
      lead ? 'Rəqib ucuz təklif verdi — sistem qiymətinizi endirdi, hazırda birincisiniz.' : `Minimum qiymətinizə (${b.min} ₼) çatdı, daha enmir. Rəqibin təklifi daha ucuzdur.`, link);
  }
  if (firstLeader.id !== leader.id && !changed.has(firstLeader.id)) {
    await notify(firstLeader.bidderId, `Təklifiniz geridə qaldı — «${t.title}»`, `Rəqib ${leader.price} ₼ təklif etdi. Önə keçmək üçün qiyməti endirin.`, link);
  }
  ping([t.ownerId, ...t.bids.map((b) => b.bidderId)], tenderId);
}

// ── BİRGƏ ALIŞ ──
// Sorğunu açan haqq ödəyir; başqaları açıq alış sorğusuna pulsuz qoşulub öz sayını yazır.
// Satıcılar ümumi sayı görür, qalib seçiləndə qoşulanlar da eyni qiymətə alır.
export async function joinTender(tenderId: number, userId: number, rawQty: unknown) {
  const quantity = Math.min(999, Math.max(1, parseInt(String(rawQty || '1')) || 1));
  const t = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: { where: { status: 'ACTIVE' }, select: { bidderId: true } }, joins: true } });
  if (!t) throw new Error('Sorğu tapılmadı');
  if (t.kind !== 'BUY') throw new Error('Yalnız alış sorğusuna qoşulmaq olar');
  if (t.ownerId === userId) throw new Error('Bu sizin öz sorğunuzdur');
  if (t.status !== 'OPEN' || t.endsAt <= new Date()) throw new Error('Bu sorğunun vaxtı bitib');
  if (t.bids.some((b) => b.bidderId === userId)) throw new Error('Bu sorğuya satıcı kimi təklif vermisiniz — alıcı kimi qoşula bilməzsiniz');
  const had = t.joins.find((j) => j.userId === userId);
  await prisma.tenderJoin.upsert({ where: { tenderId_userId: { tenderId, userId } }, create: { tenderId, userId, quantity }, update: { quantity } });
  const total = t.quantity + t.joins.filter((j) => j.userId !== userId).reduce((n, j) => n + j.quantity, 0) + quantity;
  const buyers = 1 + t.joins.filter((j) => j.userId !== userId).length + 1;
  if (!had) {
    // Həcm artdı — təklif verənlər qiyməti endirə bilər.
    await notifyMany(t.bids.map((b) => b.bidderId), `Sorğuya yeni alıcı qoşuldu — «${t.title}»`, `İndi ${buyers} alıcı, cəmi ${total} ədəd. Həcm artdı — qiymətinizi endirə bilərsiniz.`, `/sorgu/${tenderId}`);
    await notify(t.ownerId, `Sorğunuza alıcı qoşuldu — «${t.title}»`, `İndi ${buyers} alıcı, cəmi ${total} ədəd. Çox alıcı olduqca qiymət düşür.`, `/sorgu/${tenderId}`);
  }
  ping([t.ownerId, userId, ...t.bids.map((b) => b.bidderId), ...t.joins.map((j) => j.userId)], tenderId);
  return { quantity, buyers, total };
}

export async function leaveTender(tenderId: number, userId: number) {
  const t = await prisma.tender.findUnique({ where: { id: tenderId }, select: { status: true, endsAt: true, ownerId: true } });
  if (!t || t.status !== 'OPEN' || t.endsAt <= new Date()) throw new Error('Sorğu artıq bağlanıb — qoşulmanı geri götürmək olmur');
  const r = await prisma.tenderJoin.deleteMany({ where: { tenderId, userId } });
  if (!r.count) throw new Error('Bu sorğuya qoşulmamısınız');
  ping([t.ownerId, userId], tenderId);
}

/** Göndərməzdən əvvəl: eyni məhsul üçün artıq açıq alış sorğuları — onlara pulsuz qoşulmaq olar. */
export async function similarTenders(title: string, categories: string[], city: string, exceptId: number | null) {
  const words = foldText(title).split(' ').filter((w) => w.length > 1 || /\d/.test(w));
  if (!words.length) return [];
  const cats = matchingCategories(categories);
  const rows = await prisma.tender.findMany({
    where: {
      kind: 'BUY', status: 'OPEN', endsAt: { gt: new Date() }, ...(exceptId ? { ownerId: { not: exceptId } } : {}),
      AND: [{ OR: [{ city: ci(city) }, { countrywide: true }] }, { OR: [{ category: { in: cats } }, { categories: { hasSome: cats } }] }],
    },
    include: { bids: true, joins: true },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const need = Math.max(1, Math.ceil(words.length * 0.6));
  return rows
    .map((t) => { const hay = ` ${foldText(`${t.title} ${t.details || ''}`)} `; return { t, hit: words.filter((w) => (/^\d+$/.test(w) ? hay.includes(` ${w} `) : hay.includes(` ${w}`))).length }; })
    .filter((x) => x.hit >= need)
    .sort((a, b) => b.hit - a.hit)
    .slice(0, 4)
    .map((x) => x.t);
}

// ── SUAL-CAVAB ──
// Təfərrüat sərbəst mətndir, ona görə satıcı təklifdən əvvəl anonim sual verə bilir.
// Sual və cavabı sorğuya baxan hər kəs görür (kimin soruşduğu göstərilmir).
export async function askQuestion(tenderId: number, askerId: number, raw: unknown) {
  const text = String(raw || '').trim().slice(0, 300);
  if (text.length < 3) throw new Error('Sualınızı yazın');
  const t = await prisma.tender.findUnique({ where: { id: tenderId }, select: { id: true, ownerId: true, status: true, endsAt: true, kind: true, category: true, categories: true, title: true } });
  if (!t) throw new Error('Sorğu tapılmadı');
  if (t.ownerId === askerId) throw new Error('Öz sorğunuza sual verə bilməzsiniz');
  if (t.status !== 'OPEN' || t.endsAt <= new Date()) throw new Error('Bu sorğunun vaxtı bitib');
  if (t.kind === 'BUY' && !(await hasObjectFor(askerId, 'activityAreas', tenderCategories(t)))) {
    throw Object.assign(new Error(`Sual vermək üçün «${tenderCategories(t).join('», «')}» tipində obyektiniz olmalıdır`), { needsObject: true });
  }
  const asked = await prisma.tenderQuestion.count({ where: { tenderId, askerId } });
  if (asked >= TENDER_MAX_QUESTIONS) throw new Error(`Bir sorğuya ən çox ${TENDER_MAX_QUESTIONS} sual vermək olar`);
  const q = await prisma.tenderQuestion.create({ data: { tenderId, askerId, text } });
  await notify(t.ownerId, `Sorğunuza sual gəldi — «${t.title}»`, text, `/sorgu/${tenderId}`);
  ping([t.ownerId, askerId], tenderId);
  return q;
}

export async function answerQuestion(tenderId: number, questionId: number, ownerId: number, raw: unknown) {
  const answer = String(raw || '').trim().slice(0, 500);
  if (answer.length < 1) throw new Error('Cavabı yazın');
  const q = await prisma.tenderQuestion.findFirst({ where: { id: questionId, tenderId }, include: { tender: { select: { ownerId: true, title: true, bids: { where: { status: 'ACTIVE' }, select: { bidderId: true } } } } } });
  if (!q || q.tender.ownerId !== ownerId) throw new Error('Sual tapılmadı');
  const saved = await prisma.tenderQuestion.update({ where: { id: q.id }, data: { answer, answeredAt: new Date() } });
  await notify(q.askerId, `Sualınıza cavab verildi — «${q.tender.title}»`, answer, `/sorgu/${tenderId}`);
  ping([ownerId, q.askerId, ...q.tender.bids.map((b) => b.bidderId)], tenderId);
  return saved;
}

/** Tərəflər arasında sayt daxili söhbətə razılaşma mesajı yazır (telefon nömrəsi paylaşılmır). */
async function postDeal(fromId: number, toId: number, content: string, listingId: number | null) {
  const blocked = await prisma.blockedUser.findFirst({ where: { OR: [{ blockerId: toId, blockedId: fromId }, { blockerId: fromId, blockedId: toId }] }, select: { id: true } });
  if (blocked) return;
  const m = await prisma.message.create({
    data: { senderId: fromId, receiverId: toId, listingId, isBusiness: true, content, deliveredAt: isUserOnline(toId) ? new Date() : null },
    include: { sender: { select: { id: true, name: true, avatar: true } } },
  }).catch(() => null);
  if (m) { emitToUser(toId, 'chat:message', m); emitToUser(fromId, 'chat:message', m); }
}

/** Vaxt bitdi və bir neçə təklif var — sahib ilk təkliflərdən birini seçir. */
async function startSelection(t: { id: number; kind: string; title: string; ownerId: number }, bidderIds: number[], again = false) {
  const moved = await prisma.tender.updateMany({ where: { id: t.id, status: { in: ['OPEN', 'SELECTING'] } }, data: { status: 'SELECTING', selectDeadline: new Date(Date.now() + TENDER_SELECT_HOURS * H) } });
  if (!moved.count) return;
  await notify(t.ownerId, again ? `Yenidən seçin — «${t.title}»` : `Vaxt bitdi — qalibi seçin: «${t.title}»`,
    `İlk ${TENDER_SELECT_TOP} təklifdən birini ${TENDER_SELECT_HOURS} saat ərzində seçin. Seçməsəniz ${t.kind === 'BUY' ? 'ən ucuz' : 'ən yüksək'} təklif avtomatik qazanacaq.`, `/sorgu/${t.id}`);
  ping([t.ownerId, ...bidderIds], t.id);
}

/** Qalibi təyin et və alqı-satqını başlat. */
export async function awardTender(tenderId: number, bidId: number, early = false) {
  // Yarış şərti: yalnız hələ OPEN/SELECTING olan sorğu bir dəfə bağlanır.
  const locked = await prisma.tender.updateMany({
    where: { id: tenderId, status: { in: ['OPEN', 'SELECTING'] }, bids: { some: { id: bidId, status: 'ACTIVE' } } },
    data: { status: 'AWARDED', winnerBidId: bidId, selectDeadline: null, payDeadline: new Date(Date.now() + OFFER_BUY_WINDOW_HOURS * H) },
  });
  if (locked.count === 0) return null;
  const tender = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: true, joins: true } });
  if (!tender) return null;
  const win = tender.bids.find((b) => b.id === bidId);
  if (!win) return null;
  await prisma.tenderBid.update({ where: { id: win.id }, data: { status: 'WON' } });
  await prisma.tenderBid.updateMany({ where: { tenderId, id: { not: win.id }, status: 'ACTIVE' }, data: { status: 'LOST' } });

  // BUY: sahib = alıcı, təklif verən = satıcı.  SELL: sahib = satıcı, təklif verən = alıcı.
  const buyerId = tender.kind === 'BUY' ? tender.ownerId : win.bidderId;
  const sellerId = tender.kind === 'BUY' ? win.bidderId : tender.ownerId;
  const total = Math.round(win.price * tender.quantity * 100) / 100;

  let online = false;
  if (tender.kind === 'BUY' && win.listingId) {
    const l = await prisma.listing.findUnique({ where: { id: win.listingId }, select: { id: true, price: true, businessId: true, businessObjectId: true } });
    if (l && isOnlineListing(l)) {
      const po = await prisma.priceOffer.create({
        data: { listingId: l.id, buyerId, sellerId, quantity: tender.quantity, listPrice: l.price, unitPrice: win.price, message: `Sorğu №${tender.id}: ${tender.title}`.slice(0, 500), source: 'TENDER' },
      });
      await prisma.tender.update({ where: { id: tenderId }, data: { priceOfferId: po.id } });
      await openBuyWindow(po.id, win.price, 'SELLER');   // alıcıya «bu qiymətlə ala bilərsiniz» bildirişi gedir
      online = true;
    }
  }
  if (!online) {
    const deal = `✅ Sorğu №${tender.id} bağlandı: «${tender.title}» — ${tender.quantity} ədəd × ${win.price} ₼${tender.quantity > 1 ? ` (cəmi ${total} ₼)` : ''}. Görüş/çatdırılma və ödənişi burada razılaşaq.`;
    await postDeal(sellerId, buyerId, deal, win.listingId ?? null);
    await notify(buyerId, `Qalib müəyyən oldu ✅ — «${tender.title}»`, `${win.price} ₼. Satıcı ilə sayt daxili söhbətdə alışı tamamlayın.`, `/messages?chat=${sellerId}&seg=BUSINESS`);
  }
  await notify(sellerId, tender.kind === 'BUY' ? `Təklifiniz qazandı 🏆 — «${tender.title}»` : `Malınız satıldı 🏆 — «${tender.title}»`,
    online ? `${win.price} ₼. Alıcı indi sifariş verə bilər.` : `${win.price} ₼. Alıcı ilə sayt daxili söhbətdə satışı tamamlayın.`,
    online ? `/sorgu/${tenderId}` : `/messages?chat=${buyerId}&seg=BUSINESS`);
  // BİRGƏ ALIŞ: sorğuya qoşulan alıcılar da eyni satıcıdan eyni qiymətə alır.
  if (tender.kind === 'BUY') {
    for (const j of tender.joins) {
      if (j.userId === sellerId) continue;
      let bought = false;
      if (online && win.listingId) {
        try {
          const l = await prisma.listing.findUnique({ where: { id: win.listingId }, select: { id: true, price: true } });
          if (l) {
            const po = await prisma.priceOffer.create({
              data: { listingId: l.id, buyerId: j.userId, sellerId, quantity: j.quantity, listPrice: l.price, unitPrice: win.price, message: `Birgə alış — sorğu №${tender.id}: ${tender.title}`.slice(0, 500), source: 'TENDER' },
            });
            await openBuyWindow(po.id, win.price, 'SELLER');
            bought = true;
          }
        } catch (e: any) {
          console.error('[tender] join offer', tender.id, j.userId, e?.message);
        }
      }
      if (!bought) {
        await postDeal(sellerId, j.userId, `✅ Birgə alış — sorğu №${tender.id}: «${tender.title}» — ${j.quantity} ədəd × ${win.price} ₼. Qoşulduğunuz sorğunun qalib qiyməti sizə də keçərlidir; görüş/çatdırılma və ödənişi burada razılaşaq.`, win.listingId ?? null);
        await notify(j.userId, `Birgə alışda qiymət müəyyən oldu ✅ — «${tender.title}»`, `${win.price} ₼. Eyni qiymətə almaq üçün satıcı ilə sayt daxili söhbətə keçin.`, `/messages?chat=${sellerId}&seg=BUSINESS`);
      }
    }
    if (tender.joins.length) {
      const extra = tender.joins.reduce((n, j) => n + j.quantity, 0);
      await notify(sellerId, `Birgə alış: daha ${tender.joins.length} alıcı — «${tender.title}»`, `Sorğuya qoşulan alıcılar da ${win.price} ₼-ə alacaq (əlavə ${extra} ədəd). Onlarla söhbətlər açıldı.`, `/sorgu/${tenderId}`);
    }
  }
  const losers = tender.bids.filter((b) => b.id !== win.id && b.status === 'ACTIVE').map((b) => b.bidderId);
  await notifyMany(losers, `Sorğu bağlandı — «${tender.title}»`, `Qalib qiymət: ${win.price} ₼. Təklifiniz seçilmədi; qalib imtina etsə, yenidən şansınız olacaq.`, `/sorgu/${tenderId}`);
  ping([tender.ownerId, ...tender.bids.map((b) => b.bidderId), ...tender.joins.map((j) => j.userId)], tenderId);
  return { tenderId, winnerBidId: win.id, online, early };
}

/**
 * Söhbətdə tamamlanan sövdələşmənin nəticəsi.
 *   done   — yalnız sorğu sahibi təsdiqləyir → COMPLETED.
 *   failed — sahib deyirsə: qalib sözünü tutmadı → qalibə xəbərdarlıq, qalan təkliflər yenidən seçimə;
 *            qalib deyirsə: sahib imtina etdi → sahibə xəbərdarlıq, sorğu FAILED.
 */
export async function reportDeal(tenderId: number, userId: number, result: 'done' | 'failed') {
  const t = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: true } });
  const win = t?.bids.find((b) => b.id === t.winnerBidId);
  if (!t || !win || t.status !== 'AWARDED') throw new Error('Bu sorğuda gözlənilən sövdələşmə yoxdur');
  const isOwner = t.ownerId === userId, isWinner = win.bidderId === userId;
  if (!isOwner && !isWinner) throw new Error('İcazə yoxdur');
  if (t.priceOfferId) throw new Error('Bu alış saytda onlayn sifarişlə tamamlanır — nəticə avtomatik yazılır');
  const link = `/sorgu/${tenderId}`;
  const everyone = [t.ownerId, ...t.bids.map((b) => b.bidderId)];
  const guard = { id: tenderId, status: 'AWARDED', winnerBidId: win.id };

  if (result === 'done') {
    if (!isOwner) throw new Error('Sövdələşmənin baş tutduğunu sorğu sahibi təsdiqləyir');
    const ok = await prisma.tender.updateMany({ where: guard, data: { status: 'COMPLETED' } });
    if (!ok.count) throw new Error('Sorğunun vəziyyəti dəyişib');
    await notify(win.bidderId, `Sövdələşmə tamamlandı ✅ — «${t.title}»`, 'Qarşı tərəf alqı-satqının baş tutduğunu təsdiqlədi.', link);
    ping(everyone, tenderId);
    return { status: 'COMPLETED' };
  }

  if (isWinner) {
    // Sahib imtina etdi / gəlmədi.
    const ok = await prisma.tender.updateMany({ where: guard, data: { status: 'FAILED' } });
    if (!ok.count) throw new Error('Sorğunun vəziyyəti dəyişib');
    await prisma.user.update({ where: { id: t.ownerId }, data: { tenderStrikes: { increment: 1 } } }).catch(() => {});
    await notify(t.ownerId, `Sövdələşmə baş tutmadı — «${t.title}»`, 'Qalib tərəf bildirdi ki, alqı-satqı sizin tərəfinizdən tamamlanmadı. Bu, etibar göstəricinizdə qeyd olundu.', link);
    ping(everyone, tenderId);
    return { status: 'FAILED' };
  }

  // Qalib sözünü tutmadı — ona xəbərdarlıq, qalan təkliflər yenidən yarışa qayıdır.
  const rest = t.bids.filter((b) => b.status === 'LOST');
  const ok = await prisma.tender.updateMany({ where: guard, data: { status: rest.length ? 'SELECTING' : 'FAILED', winnerBidId: null, payDeadline: null } });
  if (!ok.count) throw new Error('Sorğunun vəziyyəti dəyişib');
  await prisma.tenderBid.update({ where: { id: win.id }, data: { status: 'DROPPED' } });
  await prisma.user.update({ where: { id: win.bidderId }, data: { tenderStrikes: { increment: 1 } } }).catch(() => {});
  await notify(win.bidderId, `Sövdələşmə baş tutmadı — «${t.title}»`, 'Sorğu sahibi bildirdi ki, alqı-satqı sizin tərəfinizdən tamamlanmadı. Bu, etibar göstəricinizdə qeyd olundu.', link);
  if (!rest.length) { ping(everyone, tenderId); return { status: 'FAILED' }; }
  await prisma.tenderBid.updateMany({ where: { tenderId, status: 'LOST' }, data: { status: 'ACTIVE' } });
  await notifyMany(rest.map((b) => b.bidderId), `Yenidən şansınız var — «${t.title}»`, 'Qalib imtina etdi. Təklifiniz yenidən nəzərdən keçirilir.', link);
  if (rest.length === 1) { await awardTender(tenderId, rest[0].id); return { status: 'AWARDED' }; }
  await startSelection(t, rest.map((b) => b.bidderId), true);
  return { status: 'SELECTING' };
}

/** Vaxtı bitmiş sorğuları bağla, seçim müddəti bitənlərdə qalibi təyin et, xatırlatmaları göndər. */
export async function settleDueTenders(): Promise<number> {
  const now = new Date();
  const due = await prisma.tender.findMany({ where: { status: 'OPEN', endsAt: { lte: now } }, include: { bids: { where: { status: 'ACTIVE' } } }, take: 100 });
  for (const t of due) {
    try {
      if (t.bids.length === 1) { await awardTender(t.id, t.bids[0].id); continue; }
      if (t.bids.length > 1) { await startSelection(t, t.bids.map((b) => b.bidderId)); continue; }
      const done = await prisma.tender.updateMany({ where: { id: t.id, status: 'OPEN' }, data: { status: 'EXPIRED' } });
      if (done.count) {
        await notify(t.ownerId, `Sorğunun vaxtı bitdi — «${t.title}»`, 'Bu müddətdə təklif gəlmədi. Sorğunu bir kliklə yenidən göndərə bilərsiniz.', `/sorgu/${t.id}`);
        ping([t.ownerId], t.id);
      }
    } catch (e: any) {
      console.error('[tender] settle', t.id, e?.message);
    }
  }
  // Sahib seçim etmədi — ən yaxşı qiymət avtomatik qazanır.
  const undecided = await prisma.tender.findMany({ where: { status: 'SELECTING', selectDeadline: { lte: now } }, include: { bids: { where: { status: 'ACTIVE' } } }, take: 100 });
  for (const t of undecided) {
    try {
      const best = rankBids(t.kind, t.bids)[0];
      if (best) await awardTender(t.id, best.id);
      else await prisma.tender.updateMany({ where: { id: t.id, status: 'SELECTING' }, data: { status: 'FAILED', selectDeadline: null } });
    } catch (e: any) {
      console.error('[tender] select', t.id, e?.message);
    }
  }
  // Onlayn alış pəncərəsinin nəticəsi: alındı → COMPLETED; müddəti bitdi → FAILED (+ alıcıya xəbərdarlıq).
  const awarded = await prisma.tender.findMany({ where: { status: 'AWARDED', priceOfferId: { not: null } }, select: { id: true, priceOfferId: true, ownerId: true }, take: 200 });
  if (awarded.length) {
    const offers = await prisma.priceOffer.findMany({ where: { id: { in: awarded.map((a) => a.priceOfferId!) } }, select: { id: true, status: true } });
    const st = new Map(offers.map((o) => [o.id, o.status]));
    for (const a of awarded) {
      const s = st.get(a.priceOfferId!);
      if (s === 'USED') await prisma.tender.update({ where: { id: a.id }, data: { status: 'COMPLETED' } });
      else if (s === 'EXPIRED' || s === 'CANCELLED' || s === 'REJECTED') {
        const failed = await prisma.tender.updateMany({ where: { id: a.id, status: 'AWARDED' }, data: { status: 'FAILED' } });
        // Alıcı razılaşdırılmış qiymətlə almadı — sözünü tutmadı.
        if (failed.count && s === 'EXPIRED') await prisma.user.update({ where: { id: a.ownerId }, data: { tenderStrikes: { increment: 1 } } }).catch(() => {});
      }
    }
  }
  // «Vaxt bitir» xatırlatması — hələ təklif verməmiş obyekt sahiblərinə.
  const soon = await prisma.tender.findMany({
    where: { status: 'OPEN', reminderSent: false, endsAt: { gt: now, lte: new Date(now.getTime() + TENDER_REMIND_MINUTES * MIN) }, createdAt: { lte: new Date(now.getTime() - TENDER_REMIND_MINUTES * MIN) } },
    select: { id: true, title: true, targets: { select: { userId: true } }, bids: { where: { status: 'ACTIVE' }, select: { bidderId: true } } },
    take: 50,
  });
  for (const t of soon) {
    const once = await prisma.tender.updateMany({ where: { id: t.id, reminderSent: false }, data: { reminderSent: true } });
    if (!once.count) continue;
    const bidders = new Set(t.bids.map((b) => b.bidderId));
    await notifyMany(t.targets.map((x) => x.userId).filter((id) => !bidders.has(id)), `Vaxt bitir ⏳ — «${t.title}»`,
      `Təklif vermək üçün ${TENDER_REMIND_MINUTES} dəqiqədən az vaxt qalıb.`, `/sorgu/${t.id}`);
  }
  return due.length;
}

let timer: NodeJS.Timeout | null = null;
/** Sorğu sayğacı dəqiq olmalıdır — hər 30 saniyədən bir yoxlanılır. */
export function startTenderJob() {
  if (timer) return;
  const run = () => settleDueTenders().catch((e) => console.error('[tender] job:', e?.message));
  setTimeout(run, 20 * 1000);
  timer = setInterval(run, 30 * 1000);
}
