// SORĞU / TƏKLİF (tender) məntiqi — saytın əsas axını.
//
//   BUY  : alıcı nə almaq istədiyini yazır → şəhərdəki uyğun satıcılara gedir →
//          satıcılar qiymət verir (bir-birinin qiymətini ANONİM görür) →
//          vaxt bitəndə ƏN UCUZ təklif qazanır.
//   SELL : şəxs malını başlanğıc qiymətlə satışa çıxarır → «alış pəncərəsi» açıq olan
//          mağazalar və digər alıcılar qiymət verir → ƏN BAHA təklif qazanır.
//
// Qalibdən sonra:
//   • təklif satıcının ONLAYN (biznes) elanına bağlıdırsa — mövcud «qiymət təklifi»
//     alış pəncərəsi açılır: alıcı həmin qiymətlə səbətdən alır (ödəniş, çatdırılma,
//     komissiya — hamısı adi sifariş axını ilə);
//   • əks halda — tərəflər arasında sayt daxili söhbət açılır (telefon nömrəsi göstərilmir).
import { PrismaClient, Prisma } from '@prisma/client';
import { pushLive } from './live';
import { emitToUser, isUserOnline } from './callSignaling';
import { openBuyWindow, isOnlineListing, OFFER_BUY_WINDOW_HOURS } from './priceOffer';
import { publicListingWhere } from './listingVisibility';

const prisma = new PrismaClient();
const MIN = 60 * 1000;
const H = 60 * MIN;

// Müddəti sorğu sahibi ÖZÜ təyin edir (dəqiqə ilə): 10 dəqiqədən 7 günə qədər.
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

export type TenderKind = 'BUY' | 'SELL';

async function notify(userId: number, title: string, body: string, link: string) {
  await prisma.notification.create({ data: { userId, type: 'INQUIRY', title, body, link } }).catch(() => {});
  pushLive(userId, { kind: 'notification', toast: title, tone: 'info' });
}

/** Tenderin açıq səhifəsi dəyişdi — baxan tərəflərin ekranı özü yenilənsin. */
function ping(userIds: number[], tenderId: number) {
  for (const id of new Set(userIds)) emitToUser(id, 'tender:update', { id: tenderId, at: Date.now() });
}

const ci = (v: string): Prisma.StringFilter => ({ equals: v, mode: 'insensitive' });

/** Sorğu kimə göndərilir. */
export async function findTargets(t: { kind: string; category: string; city: string; ownerId: number }): Promise<number[]> {
  const ids = new Set<number>();
  if (t.kind === 'BUY') {
    // 1) Həmin şəhərdə bu sahədə işləyən aktiv obyektlərin (mağazaların) sahibləri.
    const objects = await prisma.businessObject.findMany({
      where: { isActive: true, deletedAt: null, city: ci(t.city), activityAreas: { has: t.category }, business: { isActive: true, status: 'APPROVED' } },
      select: { business: { select: { userId: true } } },
      take: 500,
    });
    for (const o of objects) ids.add(o.business.userId);
    // 1b) VÖEN-siz şəxsi obyektlər (məs. ev ünvanı) — eyni şəhər və mağaza kateqoriyası.
    const personal = await prisma.personalObject.findMany({
      where: { isActive: true, city: ci(t.city), activityAreas: { has: t.category } },
      select: { userId: true },
      take: 500,
    });
    for (const p of personal) ids.add(p.userId);
    // 2) Həmin şəhərdə bu kateqoriyada elanı olan doğrulanmış satıcılar.
    const sellers = await prisma.listing.findMany({
      where: { ...publicListingWhere(), category: { startsWith: t.category }, city: ci(t.city), user: { sellerVerified: true } },
      select: { userId: true },
      distinct: ['userId'],
      take: 500,
    });
    for (const s of sellers) ids.add(s.userId);
  } else {
    // SELL: «alış pəncərəsi»ni bu kateqoriya üçün açmış istifadəçilər (şəhər məhdudiyyəti yoxdur).
    const buyers = await prisma.user.findMany({ where: { tenderBuyCategories: { has: t.category } }, select: { id: true }, take: 1000 });
    for (const b of buyers) ids.add(b.id);
  }
  ids.delete(t.ownerId);
  return [...ids];
}

export async function createTender(ownerId: number, d: {
  kind: TenderKind; title: string; category: string; subCategory?: string | null; specs?: Record<string, string> | null;
  condition: string; details?: string | null;
  quantity: number; city: string; askPrice?: number | null; images?: string[]; durationMinutes: number;
}) {
  const open = await prisma.tender.count({ where: { ownerId, status: 'OPEN' } });
  if (open >= TENDER_MAX_OPEN) throw new Error(`Eyni anda ən çox ${TENDER_MAX_OPEN} açıq sorğunuz ola bilər`);
  const tender = await prisma.tender.create({
    data: {
      kind: d.kind, ownerId, title: d.title, category: d.category, subCategory: d.subCategory || null, specs: d.specs || undefined, condition: d.condition, details: d.details || null,
      quantity: d.quantity, city: d.city, askPrice: d.askPrice ?? null, images: d.images || [],
      // `durationHours` köhnə sahədir (tam saat) — dəqiq müddət endsAt-dadır.
      durationHours: Math.max(1, Math.round(d.durationMinutes / 60)), endsAt: new Date(Date.now() + d.durationMinutes * MIN),
    },
  });
  const targets = await findTargets(tender);
  if (targets.length) {
    await prisma.tenderTarget.createMany({ data: targets.map((userId) => ({ tenderId: tender.id, userId })), skipDuplicates: true });
    const title = d.kind === 'BUY' ? `Yeni alış sorğusu: «${d.title}»` : `Satışda: «${d.title}»`;
    // Qarşı tərəf konkret nə istənildiyini bildirişdən də görsün: «Yaddaş: 256 GB · Rəng: Qara».
    const want = Object.entries(d.specs || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
    const where = [d.city, want].filter(Boolean).join(' · ');
    const body = d.kind === 'BUY'
      ? `${where} · ${d.quantity} ədəd. Qiymət təklifinizi ${durationLabel(d.durationMinutes)} ərzində verin — ən ucuz təklif qazanır.`
      : `${where} · başlanğıc qiymət ${d.askPrice} ₼. ${durationLabel(d.durationMinutes)} ərzində təklif verin — ən yüksək təklif qazanır.`;
    await prisma.notification.createMany({ data: targets.map((userId) => ({ userId, type: 'INQUIRY', title, body, link: `/sorgu/${tender.id}` })) }).catch(() => {});
    pushLive(targets, { kind: 'notification', toast: title, tone: 'info' });
  }
  return { tender, targetCount: targets.length };
}

/** Qalibi müəyyən edən sıralama: BUY — ucuzdan bahaya, SELL — bahadan ucuza; bərabərlikdə əvvəl verən. */
export function rankBids<T extends { price: number; updatedAt: Date }>(kind: string, bids: T[]): T[] {
  return [...bids].sort((a, b) => (kind === 'BUY' ? a.price - b.price : b.price - a.price) || a.updatedAt.getTime() - b.updatedAt.getTime());
}

export async function placeBid(tenderId: number, bidderId: number, d: { price: number; message?: string | null; listingId?: number | null }) {
  const tender = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: { where: { status: 'ACTIVE' } } } });
  if (!tender) throw new Error('Sorğu tapılmadı');
  if (tender.ownerId === bidderId) throw new Error('Öz sorğunuza təklif verə bilməzsiniz');
  if (tender.status !== 'OPEN' || tender.endsAt <= new Date()) throw new Error('Bu sorğunun vaxtı bitib');
  const price = Math.round(Number(d.price) * 100) / 100;
  if (!Number.isFinite(price) || price <= 0) throw new Error('Qiymət düzgün deyil');

  const mine = await prisma.tenderBid.findUnique({ where: { tenderId_bidderId: { tenderId, bidderId } } });
  if (tender.kind === 'BUY') {
    // Satan tərəf — doğrulanmış satıcı, yaxud bu kateqoriyada şəxsi obyekti olan şəxs.
    const u = await prisma.user.findUnique({ where: { id: bidderId }, select: { sellerVerified: true } });
    const personal = u?.sellerVerified ? 1 : await prisma.personalObject.count({ where: { userId: bidderId, isActive: true, activityAreas: { has: tender.category } } });
    if (!u?.sellerVerified && !personal) throw Object.assign(new Error('Təklif vermək üçün bu kateqoriyada obyektiniz olmalıdır (mağaza və ya şəxsi obyekt)'), { needsVerification: true });
    if (tender.askPrice && price > tender.askPrice) throw new Error(`Alıcının maksimum büdcəsi ${tender.askPrice} ₼-dır`);
    if (mine && mine.status === 'ACTIVE' && price > mine.price - TENDER_MIN_STEP) throw new Error(`Yeni təklif əvvəlkindən ən azı ${TENDER_MIN_STEP} ₼ ucuz olmalıdır (hazırda ${mine.price} ₼)`);
  } else {
    if (tender.askPrice && price < tender.askPrice) throw new Error(`Başlanğıc qiymət ${tender.askPrice} ₼-dır — ondan aşağı təklif olmaz`);
    if (mine && mine.status === 'ACTIVE' && price < mine.price + TENDER_MIN_STEP) throw new Error(`Yeni təklif əvvəlkindən ən azı ${TENDER_MIN_STEP} ₼ yüksək olmalıdır (hazırda ${mine.price} ₼)`);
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
  const bid = mine
    ? await prisma.tenderBid.update({ where: { id: mine.id }, data: { price, message, listingId, status: 'ACTIVE' } })
    : await prisma.tenderBid.create({ data: { tenderId, bidderId, price, message, listingId } });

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
    await notify(prevLeader.bidderId, `Təklifiniz geridə qaldı — «${tender.title}»`, tender.kind === 'BUY' ? `Rəqib ${price} ₼ təklif etdi. Qalib olmaq üçün qiyməti endirin.` : `Rəqib ${price} ₼ təklif etdi. Qalib olmaq üçün qiyməti artırın.`, `/sorgu/${tenderId}`);
  }
  ping([tender.ownerId, ...tender.bids.map((b) => b.bidderId), bidderId], tenderId);
  return { bid, endsAt };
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

/** Qalibi təyin et və alqı-satqını başlat. */
export async function awardTender(tenderId: number, bidId: number, early = false) {
  // Yarış şərti: yalnız hələ OPEN olan sorğu bir dəfə bağlanır.
  const locked = await prisma.tender.updateMany({ where: { id: tenderId, status: 'OPEN' }, data: { status: 'AWARDED', winnerBidId: bidId, payDeadline: new Date(Date.now() + OFFER_BUY_WINDOW_HOURS * H) } });
  if (locked.count === 0) return null;
  const tender = await prisma.tender.findUnique({ where: { id: tenderId }, include: { bids: true } });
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
  const losers = tender.bids.filter((b) => b.id !== win.id && b.status === 'ACTIVE').map((b) => b.bidderId);
  for (const id of losers) await notify(id, `Sorğu bağlandı — «${tender.title}»`, `Qalib qiymət: ${win.price} ₼. Təklifiniz qazanmadı.`, `/sorgu/${tenderId}`);
  ping([tender.ownerId, ...tender.bids.map((b) => b.bidderId)], tenderId);
  return { tenderId, winnerBidId: win.id, online, early };
}

/** Vaxtı bitmiş sorğuları bağla: təklif varsa qalibi seç, yoxdursa «təklif gəlmədi». */
export async function settleDueTenders(): Promise<number> {
  const due = await prisma.tender.findMany({ where: { status: 'OPEN', endsAt: { lte: new Date() } }, include: { bids: { where: { status: 'ACTIVE' } } }, take: 100 });
  for (const t of due) {
    try {
      const best = rankBids(t.kind, t.bids)[0];
      if (best) { await awardTender(t.id, best.id); continue; }
      const done = await prisma.tender.updateMany({ where: { id: t.id, status: 'OPEN' }, data: { status: 'EXPIRED' } });
      if (done.count) {
        await notify(t.ownerId, `Sorğunun vaxtı bitdi — «${t.title}»`, 'Bu müddətdə təklif gəlmədi. Sorğunu yenidən göndərə bilərsiniz.', `/sorgu/${t.id}`);
        ping([t.ownerId], t.id);
      }
    } catch (e: any) {
      console.error('[tender] settle', t.id, e?.message);
    }
  }
  // Onlayn alış pəncərəsinin nəticəsi: alındı → COMPLETED; müddəti bitdi → FAILED.
  const awarded = await prisma.tender.findMany({ where: { status: 'AWARDED', priceOfferId: { not: null } }, select: { id: true, priceOfferId: true, ownerId: true, title: true }, take: 200 });
  if (awarded.length) {
    const offers = await prisma.priceOffer.findMany({ where: { id: { in: awarded.map((a) => a.priceOfferId!) } }, select: { id: true, status: true } });
    const st = new Map(offers.map((o) => [o.id, o.status]));
    for (const a of awarded) {
      const s = st.get(a.priceOfferId!);
      if (s === 'USED') await prisma.tender.update({ where: { id: a.id }, data: { status: 'COMPLETED' } });
      else if (s === 'EXPIRED' || s === 'CANCELLED' || s === 'REJECTED') await prisma.tender.update({ where: { id: a.id }, data: { status: 'FAILED' } });
    }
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
