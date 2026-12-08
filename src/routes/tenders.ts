// SORĞU / TƏKLİF (tender) API — bax: services/tender.ts.
//
// MƏXFİLİK: heç bir cavabda telefon nömrəsi yoxdur. Təklif verənlər bir-birini
// görmür — yalnız qiymətlər və öz sırası. Sorğu sahibi təklif verənin adını
// (mağaza/istifadəçi adı) və reytinqini görür, nömrəsini yox.
import { Router, Request, Response } from 'express';
import { PrismaClient, Prisma } from '@prisma/client';
import { adminAuth, AuthRequest, verifyTokenUserId } from '../middleware/auth';
import { upload } from '../middleware/upload';
import { processImages } from '../middleware/imageProcess';
import { inquiryLimiter } from '../middleware/rateLimiter';
import { publicListingWhere } from '../services/listingVisibility';
import {
  createTender, placeBid, awardTender, settleDueTenders, rankBids,
  TENDER_MIN_MINUTES, TENDER_MAX_MINUTES, TENDER_DEFAULT_MINUTES, TENDER_SNIPE_MINUTES, TENDER_MIN_STEP, type TenderKind,
} from '../services/tender';

import { STORE_CATEGORIES } from '../services/storeCategories';

const router = Router();
const prisma = new PrismaClient();

const CONDITIONS = ['NEW', 'USED', 'ANY'];

type BidRow = { id: number; bidderId: number; price: number; message: string | null; listingId: number | null; status: string; createdAt: Date; updatedAt: Date };

/** Siyahı kartı üçün qısa görünüş (heç bir şəxsi məlumat yoxdur). */
function card(t: any, viewerId: number | null) {
  const active: BidRow[] = (t.bids || []).filter((b: BidRow) => b.status === 'ACTIVE' || b.status === 'WON');
  const ranked = rankBids(t.kind, active);
  const mine = viewerId ? (t.bids || []).find((b: BidRow) => b.bidderId === viewerId && b.status !== 'WITHDRAWN') : null;
  const myRank = mine ? ranked.findIndex((b) => b.id === mine.id) + 1 : 0;
  return {
    id: t.id, kind: t.kind, title: t.title, category: t.category, condition: t.condition, details: t.details,
    subCategory: t.subCategory ?? null, specs: t.specs ?? null,
    quantity: t.quantity, city: t.city, askPrice: t.askPrice, images: t.images, durationHours: t.durationHours,
    endsAt: t.endsAt, status: t.status, createdAt: t.createdAt, payDeadline: t.payDeadline,
    bidCount: active.length, bestPrice: ranked[0]?.price ?? null,
    isOwner: viewerId === t.ownerId,
    myBid: mine ? { id: mine.id, price: mine.price, status: mine.status, rank: myRank || null } : null,
  };
}

const viewer = (req: Request): number | null => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  return token ? verifyTokenUserId(token) : null;
};

// POST /tenders — yeni sorğu (BUY) və ya satış (SELL).
router.post('/tenders', inquiryLimiter, adminAuth, upload.array('images', 5), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const kind: TenderKind = String(b.kind || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const title = String(b.title || '').trim().slice(0, 140);
    const category = String(b.category || '').trim().slice(0, 80);
    const city = String(b.city || '').trim().slice(0, 60);
    const subCategory = String(b.subCategory || '').trim().slice(0, 160) || null;
    // Kateqoriyaya xas tələblər: { "Yaddaş": "256 GB", ... } — yalnız qısa mətn cütləri saxlanır.
    let specs: Record<string, string> | null = null;
    try {
      const raw = typeof b.specs === 'string' && b.specs ? JSON.parse(b.specs) : b.specs;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw).slice(0, 20)) {
          const key = String(k).trim().slice(0, 40), val = String(v ?? '').trim().slice(0, 80);
          if (key && val) out[key] = val;
        }
        if (Object.keys(out).length) specs = out;
      }
    } catch { /* yanlış JSON — tələblərsiz davam edirik */ }
    let condition = String(b.condition || 'ANY').toUpperCase();
    if (!CONDITIONS.includes(condition)) condition = 'ANY';
    if (kind === 'SELL' && condition === 'ANY') condition = 'USED';
    const quantity = Math.min(999, Math.max(1, parseInt(String(b.quantity || '1')) || 1));
    // Müddəti sahib özü təyin edir (dəqiqə). Köhnə klient `durationHours` göndərə bilər.
    const rawMin = b.durationMinutes !== undefined && b.durationMinutes !== '' ? Number(b.durationMinutes) : b.durationHours ? Number(b.durationHours) * 60 : TENDER_DEFAULT_MINUTES;
    if (!Number.isFinite(rawMin) || rawMin < TENDER_MIN_MINUTES || rawMin > TENDER_MAX_MINUTES) {
      res.status(400).json({ success: false, message: `Müddət ${TENDER_MIN_MINUTES} dəqiqədən 7 günə qədər ola bilər` }); return;
    }
    const durationMinutes = Math.round(rawMin);
    const ask = b.askPrice !== undefined && b.askPrice !== '' ? Number(b.askPrice) : null;
    if (title.length < 3) { res.status(400).json({ success: false, message: 'Məhsulun adını yazın (ən azı 3 simvol)' }); return; }
    if (!STORE_CATEGORIES.includes(category)) { res.status(400).json({ success: false, message: 'Mağaza kateqoriyasını seçin' }); return; }
    if (!city) { res.status(400).json({ success: false, message: 'Şəhəri seçin' }); return; }
    if (ask !== null && (!Number.isFinite(ask) || ask <= 0)) { res.status(400).json({ success: false, message: 'Qiymət düzgün deyil' }); return; }
    if (kind === 'SELL' && ask === null) { res.status(400).json({ success: false, message: 'Başlanğıc qiyməti yazın' }); return; }
    const files = (req.files as Express.Multer.File[]) || [];
    const { tender, targetCount } = await createTender(req.adminId!, {
      kind, title, category, subCategory, specs, condition, details: String(b.details || '').trim().slice(0, 1000) || null,
      quantity, city, askPrice: ask, images: kind === 'SELL' ? files.map((f) => f.filename) : [], durationMinutes,
    });
    res.status(201).json({ success: true, tender: card({ ...tender, bids: [] }, req.adminId!), targetCount });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/feed — açıq sorğular (hamıya açıq; əsas səhifənin canlı lenti).
router.get('/tenders/feed', async (req: Request, res: Response) => {
  try {
    await settleDueTenders();
    const me = viewer(req);
    const where: Prisma.TenderWhereInput = { status: 'OPEN', endsAt: { gt: new Date() } };
    const kind = String(req.query.kind || '').toUpperCase();
    if (kind === 'BUY' || kind === 'SELL') where.kind = kind;
    if (req.query.city) where.city = { equals: String(req.query.city), mode: 'insensitive' };
    if (req.query.category) where.category = String(req.query.category);
    const rows = await prisma.tender.findMany({ where, include: { bids: true }, orderBy: { endsAt: 'asc' }, take: 60 });
    res.json({ success: true, tenders: rows.map((t) => card(t, me)) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/my — mənim sorğularım (alıcı / satan tərəfin paneli).
router.get('/tenders/my', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    await settleDueTenders();
    const rows = await prisma.tender.findMany({ where: { ownerId: req.adminId! }, include: { bids: true }, orderBy: { createdAt: 'desc' }, take: 100 });
    res.json({ success: true, tenders: rows.map((t) => card(t, req.adminId!)) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/incoming — mənə gələn sorğular + təklif verdiklərim (təklif verən tərəfin paneli).
router.get('/tenders/incoming', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    await settleDueTenders();
    const me = req.adminId!;
    const since = new Date(Date.now() - 14 * 24 * 3600 * 1000);
    const rows = await prisma.tender.findMany({
      where: { ownerId: { not: me }, createdAt: { gte: since }, OR: [{ targets: { some: { userId: me } } }, { bids: { some: { bidderId: me } } }] },
      include: { bids: true, targets: { where: { userId: me }, select: { seen: true } } },
      orderBy: { createdAt: 'desc' },
      take: 150,
    });
    await prisma.tenderTarget.updateMany({ where: { userId: me, seen: false }, data: { seen: true } });
    res.json({ success: true, tenders: rows.map((t) => ({ ...card(t, me), isNew: t.targets[0]?.seen === false })) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/unread-count — baxılmamış gələn sorğuların sayı (menyu nişanı).
router.get('/tenders/unread-count', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const count = await prisma.tenderTarget.count({ where: { userId: req.adminId!, seen: false, tender: { status: 'OPEN' } } });
    res.json({ success: true, count });
  } catch {
    res.json({ success: true, count: 0 });
  }
});

// «Alış pəncərəsi» — hansı kateqoriyalarda satış sorğularını qəbul edirəm.
router.get('/tenders/buy-settings', adminAuth, async (req: AuthRequest, res: Response) => {
  const u = await prisma.user.findUnique({ where: { id: req.adminId! }, select: { tenderBuyCategories: true } }).catch(() => null);
  res.json({ success: true, categories: u?.tenderBuyCategories || [] });
});
router.put('/tenders/buy-settings', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const list: string[] = Array.isArray(req.body?.categories) ? req.body.categories.filter((c: unknown) => typeof c === 'string').map((c: string) => c.slice(0, 80)).slice(0, 40) : [];
    await prisma.user.update({ where: { id: req.adminId! }, data: { tenderBuyCategories: Array.from(new Set(list)) } });
    res.json({ success: true, categories: Array.from(new Set(list)) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/my-listings?q= — təklifə bağlamaq üçün öz aktiv elanlarım.
router.get('/tenders/my-listings', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    const rows = await prisma.listing.findMany({
      where: { ...publicListingWhere(), userId: req.adminId!, type: 'PRODUCT', ...(q ? { title: { contains: q, mode: 'insensitive' } } : {}) },
      select: { id: true, title: true, price: true, images: true, businessId: true, businessObjectId: true },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    res.json({ success: true, listings: rows.map((l) => ({ id: l.id, title: l.title, price: l.price, image: l.images?.[0] || null, online: !!(l.businessId || l.businessObjectId) })) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/:id — tam görünüş. Təkliflər roldan asılı göstərilir.
router.get('/tenders/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    if (!Number.isFinite(id)) { res.status(400).json({ success: false, message: 'Yanlış ID' }); return; }
    await settleDueTenders();
    const me = viewer(req);
    const t = await prisma.tender.findUnique({ where: { id }, include: { bids: true } });
    if (!t) { res.status(404).json({ success: false, message: 'Sorğu tapılmadı' }); return; }
    const isOwner = me === t.ownerId;
    const live: BidRow[] = t.bids.filter((b) => b.status === 'ACTIVE' || b.status === 'WON' || b.status === 'LOST');
    const ranked = rankBids(t.kind, live);

    // Sahib təklif verənin ADINI və reytinqini görür (nömrəsini yox); rəqiblər bir-birini anonim görür.
    let names = new Map<number, { name: string; avgRating: number | null; ratingCount: number; store: string | null }>();
    if (isOwner && ranked.length) {
      const users = await prisma.user.findMany({
        where: { id: { in: ranked.map((b) => b.bidderId) } },
        select: { id: true, name: true, avgRating: true, ratingCount: true, businesses: { where: { isActive: true }, select: { name: true }, take: 1 } },
      });
      names = new Map(users.map((u) => [u.id, { name: u.name, avgRating: u.avgRating, ratingCount: u.ratingCount, store: u.businesses[0]?.name || null }]));
    }
    const listingIds = ranked.map((b) => b.listingId).filter((x): x is number => !!x);
    const listings = listingIds.length ? await prisma.listing.findMany({ where: { id: { in: listingIds } }, select: { id: true, title: true, images: true, businessId: true, businessObjectId: true } }) : [];
    const lmap = new Map(listings.map((l) => [l.id, l]));

    const bids = ranked.map((b, i) => {
      const mine = me === b.bidderId;
      const l = b.listingId ? lmap.get(b.listingId) : null;
      const n = names.get(b.bidderId);
      return {
        id: b.id, rank: i + 1, price: b.price, status: b.status, mine, updatedAt: b.updatedAt,
        // Mesaj və elan yalnız sahibə və təklifin öz müəllifinə görünür.
        message: isOwner || mine ? b.message : null,
        listing: (isOwner || mine) && l ? { id: l.id, title: l.title, image: l.images?.[0] || null, online: !!(l.businessId || l.businessObjectId) } : null,
        bidder: isOwner && n ? { id: b.bidderId, name: n.store || n.name, avgRating: n.avgRating, ratingCount: n.ratingCount } : null,
      };
    });
    res.json({
      success: true,
      tender: { ...card(t, me), winnerBidId: t.winnerBidId, priceOfferId: isOwner || bids.some((b) => b.mine && b.status === 'WON') ? t.priceOfferId : null, extendedCount: t.extendedCount },
      bids,
      rules: { snipeMinutes: TENDER_SNIPE_MINUTES, minStep: TENDER_MIN_STEP },
    });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/bid — təklif ver / qiyməti dəyiş.
router.post('/tenders/:id/bid', inquiryLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const r = await placeBid(id, req.adminId!, { price: Number(req.body?.price), message: req.body?.message, listingId: req.body?.listingId ? Number(req.body.listingId) : null });
    res.json({ success: true, bid: { id: r.bid.id, price: r.bid.price }, endsAt: r.endsAt });
  } catch (e: any) {
    res.status(e.needsVerification ? 403 : 400).json({ success: false, message: e.message, needsVerification: !!e.needsVerification });
  }
});

// DELETE /tenders/:id/bid — təklifi geri götür (yalnız sorğu açıq ikən).
router.delete('/tenders/:id/bid', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const t = await prisma.tender.findUnique({ where: { id }, select: { status: true, endsAt: true, ownerId: true } });
    if (!t || t.status !== 'OPEN' || t.endsAt <= new Date()) { res.status(400).json({ success: false, message: 'Sorğu artıq bağlanıb — təklif geri götürülə bilməz' }); return; }
    const r = await prisma.tenderBid.updateMany({ where: { tenderId: id, bidderId: req.adminId!, status: 'ACTIVE' }, data: { status: 'WITHDRAWN' } });
    if (!r.count) { res.status(404).json({ success: false, message: 'Aktiv təklifiniz yoxdur' }); return; }
    res.json({ success: true });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/accept/:bidId — sahib vaxt bitmədən təklifi qəbul edir.
router.post('/tenders/:id/accept/:bidId', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const bidId = parseInt(String(req.params.bidId));
    const t = await prisma.tender.findUnique({ where: { id }, include: { bids: { where: { id: bidId, status: 'ACTIVE' } } } });
    if (!t || t.ownerId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    if (t.status !== 'OPEN') { res.status(400).json({ success: false, message: 'Bu sorğu artıq bağlanıb' }); return; }
    if (!t.bids.length) { res.status(404).json({ success: false, message: 'Təklif tapılmadı' }); return; }
    const r = await awardTender(id, bidId, true);
    if (!r) { res.status(400).json({ success: false, message: 'Bu sorğu artıq bağlanıb' }); return; }
    res.json({ success: true, ...r });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/cancel — sahib ləğv edir (yalnız təklif gəlməyibsə: verilən sözə əməl olunsun).
router.post('/tenders/:id/cancel', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const t = await prisma.tender.findUnique({ where: { id }, include: { bids: { where: { status: 'ACTIVE' }, select: { id: true } } } });
    if (!t || t.ownerId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    if (t.status !== 'OPEN') { res.status(400).json({ success: false, message: 'Bu sorğu artıq bağlanıb' }); return; }
    if (t.bids.length) { res.status(400).json({ success: false, message: 'Artıq təklif gəlib — sorğu ləğv edilə bilməz. Bəyəndiyiniz təklifi qəbul edə bilərsiniz.' }); return; }
    await prisma.tender.update({ where: { id }, data: { status: 'CANCELLED' } });
    res.json({ success: true });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

export default router;
