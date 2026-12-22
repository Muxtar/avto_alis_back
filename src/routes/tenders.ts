// SORĞU / TƏKLİF (tender) API — bax: services/tender.ts.
//
// MƏXFİLİK: heç bir cavabda telefon nömrəsi yoxdur. Təklif verənlər bir-birini
// görmür — yalnız qiymətlər, şərtlər və öz sırası. Sorğu sahibi təklif verənin adını
// (mağaza/istifadəçi adı), reytinqini və etibar göstəricisini görür, nömrəsini yox.
import { Router, Request, Response } from 'express';
import { PrismaClient, Prisma } from '@prisma/client';
import { adminAuth, AuthRequest, verifyTokenUserId } from '../middleware/auth';
import { upload } from '../middleware/upload';
import { processImages } from '../middleware/imageProcess';
import { inquiryLimiter } from '../middleware/rateLimiter';
import { publicListingWhere } from '../services/listingVisibility';
import { tenderCategories,
  createTender, pickableObjects, TENDER_MAX_PICKED, repeatTender, placeBid, awardTender, reportDeal, settleDueTenders, rankBids, tenderReach, trustOf, hasObjectFor,
  askQuestion, answerQuestion, joinTender, leaveTender, similarTenders, BID_WARRANTIES, TENDER_AUTO_RULES_MAX, TENDER_AUTO_STEP,
  TENDER_MIN_MINUTES, TENDER_MAX_MINUTES, TENDER_DEFAULT_MINUTES, TENDER_SNIPE_MINUTES, TENDER_MIN_STEP, TENDER_SELECT_TOP, TENDER_SELECT_HOURS, TENDER_MAX_QUESTIONS,
  type TenderKind,
} from '../services/tender';
import { STORE_CATEGORIES, TENDER_MAX_CATEGORIES, cleanStoreCategories, matchingCategories } from '../services/storeCategories';
import { feeState, feeAmount, consumeFee, reopenFee } from '../services/businessFee';
import { createPayment as createGatewayPayment } from '../services/paymentGateway';

const PUBLIC_BACKEND_URL = process.env.PUBLIC_BACKEND_URL || `http://localhost:${process.env.PORT || 5001}`;

import { parsePlaces, addOutreach } from '../services/tenderOutreach';

const router = Router();
const prisma = new PrismaClient();

const CONDITIONS = ['NEW', 'USED', 'ANY'];

type BidRow = {
  id: number; bidderId: number; price: number; message: string | null; listingId: number | null; status: string; createdAt: Date; updatedAt: Date;
  condition: string | null; warranty: string | null; delivery: boolean; images: string[]; autoMin: number | null; autoStep: number | null;
};

/** Siyahı kartı üçün qısa görünüş (heç bir şəxsi məlumat yoxdur). */
function card(t: any, viewerId: number | null) {
  const active: BidRow[] = (t.bids || []).filter((b: BidRow) => b.status === 'ACTIVE' || b.status === 'WON');
  const ranked = rankBids(t.kind, active);
  const mine = viewerId ? (t.bids || []).find((b: BidRow) => b.bidderId === viewerId && b.status !== 'WITHDRAWN') : null;
  const myRank = mine ? ranked.findIndex((b) => b.id === mine.id) + 1 : 0;
  const joins: { userId: number; quantity: number }[] = t.joins || [];
  const myJoin = viewerId ? joins.find((j) => j.userId === viewerId) : null;
  return {
    id: t.id, kind: t.kind, title: t.title, category: t.category, categories: tenderCategories(t), condition: t.condition, details: t.details,
    subCategory: t.subCategory ?? null, specs: t.specs ?? null,   // köhnə sorğularda ola bilər
    purpose: t.purpose || 'PURCHASE', wantedAt: t.wantedAt ?? null, people: t.people ?? null,
    quantity: t.quantity, city: t.city, countrywide: !!t.countrywide, askPrice: t.askPrice, images: t.images, durationHours: t.durationHours,
    endsAt: t.endsAt, selectDeadline: t.selectDeadline ?? null, status: t.status, createdAt: t.createdAt, payDeadline: t.payDeadline,
    bidCount: active.length, bestPrice: ranked[0]?.price ?? null,
    // Birgə alış: sorğunu açan + qoşulanlar. Satıcılar ümumi sayı görür.
    buyers: 1 + joins.length, totalQuantity: t.quantity + joins.reduce((n, j) => n + j.quantity, 0),
    joined: myJoin ? { quantity: myJoin.quantity } : null,
    isOwner: viewerId === t.ownerId,
    myBid: mine ? { id: mine.id, price: mine.price, status: mine.status, rank: myRank || null } : null,
  };
}

const viewer = (req: Request): number | null => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  return token ? verifyTokenUserId(token) : null;
};
/** Sorğunun mağaza tipləri: `categories` (JSON siyahı) və ya köhnə tək `category`. */
const requestCategories = (src: any): string[] => cleanStoreCategories(src?.categories ?? (src?.category ? [String(src.category)] : []));
const fail = (res: Response, e: any) => res.status(e?.needsObject ? 403 : 400).json({ success: false, message: e?.message || 'Xəta baş verdi', needsObject: !!e?.needsObject });

/** İşarələnmiş obyekt açarları: JSON siyahı və ya vergüllə ayrılmış mətn («b12,p5»). */
const objectKeys = (raw: any): string[] => {
  let list: unknown = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { list = raw.split(','); } }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((k) => String(k).trim()).filter((k) => /^[bp]\d{1,9}$/.test(k)))].slice(0, TENDER_MAX_PICKED);
};

// GET /tenders/objects?kind=&categories=[JSON]&city=&q= — sorğuya uyğun obyektlər (siyahı + xəritə üçün).
// Telefon və sahib məlumatı qaytarılmır; şəxsi obyektin ünvanı da gizlidir.
router.get('/tenders/objects', async (req: Request, res: Response) => {
  try {
    const categories = requestCategories(req.query);
    const q = String(req.query.q || '').trim().slice(0, 60);
    const city = String(req.query.city || '').trim().slice(0, 60);
    const kind = String(req.query.kind || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    res.json({ success: true, objects: await pickableObjects(kind, categories, city || null, q, viewer(req)) });
  } catch {
    res.json({ success: true, objects: [] });
  }
});

// POST /tenders — yeni sorğu (BUY) və ya satış (SELL). Şəkil hər iki halda əlavə oluna bilər.
router.post('/tenders', inquiryLimiter, adminAuth, upload.array('images', 5), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const kind: TenderKind = String(b.kind || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const title = String(b.title || '').trim().slice(0, 140);
    const categories = requestCategories(b);
    const city = String(b.city || '').trim().slice(0, 60);
    let condition = String(b.condition || 'ANY').toUpperCase();
    if (!CONDITIONS.includes(condition)) condition = 'ANY';
    if (kind === 'SELL' && condition === 'ANY') condition = 'USED';
    const quantity = Math.min(999, Math.max(1, parseInt(String(b.quantity || '1')) || 1));
    const rawMin = b.durationMinutes !== undefined && b.durationMinutes !== '' ? Number(b.durationMinutes) : b.durationHours ? Number(b.durationHours) * 60 : TENDER_DEFAULT_MINUTES;
    if (!Number.isFinite(rawMin) || rawMin < TENDER_MIN_MINUTES || rawMin > TENDER_MAX_MINUTES) {
      res.status(400).json({ success: false, message: `Müddət ${TENDER_MIN_MINUTES} dəqiqədən 7 günə qədər ola bilər` }); return;
    }
    const durationMinutes = Math.round(rawMin);
    const ask = b.askPrice !== undefined && b.askPrice !== '' ? Number(b.askPrice) : null;
    if (title.length < 3) { res.status(400).json({ success: false, message: 'Məhsulun adını yazın (ən azı 3 simvol)' }); return; }
    if (!categories.length) { res.status(400).json({ success: false, message: 'Sorğunun hansı mağazalara gedəcəyini seçin' }); return; }
    if (categories.length > TENDER_MAX_CATEGORIES) { res.status(400).json({ success: false, message: `Ən çox ${TENDER_MAX_CATEGORIES} mağaza tipi seçmək olar` }); return; }
    if (!city) { res.status(400).json({ success: false, message: 'Şəhəri seçin' }); return; }
    if (ask !== null && (!Number.isFinite(ask) || ask <= 0)) { res.status(400).json({ success: false, message: 'Qiymət düzgün deyil' }); return; }
    if (kind === 'SELL' && ask === null) { res.status(400).json({ success: false, message: 'Başlanğıc qiyməti yazın' }); return; }
    // Bron / rezerv: nə vaxta lazımdır (istəyə bağlı, keçmiş tarix olmaz) və neçə nəfər.
    const purpose = kind === 'BUY' && ['BOOKING', 'RESERVE'].includes(String(b.purpose || '').toUpperCase()) ? String(b.purpose).toUpperCase() : 'PURCHASE';
    let wantedAt: Date | null = null;
    if (purpose !== 'PURCHASE' && b.wantedAt) {
      const d = new Date(String(b.wantedAt));
      if (Number.isNaN(d.getTime()) || d.getTime() < Date.now() - 60 * 60 * 1000 || d.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) { res.status(400).json({ success: false, message: 'Tarixi düzgün seçin' }); return; }
      wantedAt = d;
    }
    const peopleRaw = parseInt(String(b.people || ''), 10);
    const people = purpose === 'BOOKING' && Number.isFinite(peopleRaw) && peopleRaw > 0 ? Math.min(999, peopleRaw) : null;
    const files = (req.files as Express.Multer.File[]) || [];
    // ALIŞ sorğusu haqlıdır (tarif admin paneldə; 0 = pulsuz). Satış və başqasının sorğusuna qoşulmaq pulsuzdur.
    const fee = kind === 'BUY' ? await consumeFee(req.adminId!, null, 'TENDER') : { ok: true, feeId: null };
    if (!fee.ok) { res.status(402).json({ success: false, needsFee: true, amount: await feeAmount('TENDER'), message: 'Alış sorğusu açmaq üçün sorğu haqqını ödəyin — və ya oxşar açıq sorğuya pulsuz qoşulun' }); return; }
    try {
      const { tender, targetCount } = await createTender(req.adminId!, {
        kind, title, categories, condition, details: String(b.details || '').trim().slice(0, 1000) || null,
        quantity, city, countrywide: b.countrywide === '1' || b.countrywide === 'true' || b.countrywide === true,
        askPrice: ask, images: files.map((f) => f.filename), durationMinutes, objectKeys: objectKeys(b.objects), purpose, wantedAt, people,
      });
      // Saytda olmayan (Google) obyektlər — admin təsdiqindən sonra SMS ilə xəbər verilir.
      const places = kind === 'BUY' ? parsePlaces(b.places) : [];
      const outreachCount = places.length ? await addOutreach(tender.id, places).catch(() => 0) : 0;
      res.status(201).json({ success: true, tender: card({ ...tender, bids: [] }, req.adminId!), targetCount, outreachCount });
    } catch (e) {
      await reopenFee(fee.feeId);   // sorğu yaranmadı — ödənilmiş haqq yanmır
      throw e;
    }
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// ── SORĞU HAQQI ── (birdəfəlik haqlar sistemi: services/businessFee.ts, purpose = TENDER)
router.get('/tenders/fee', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, ...(await feeState(req.adminId!, 'TENDER')) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// Ödənişi başlat — şlüz səhifəsinin linkini qaytarır. Ödənildiyi yalnız şlüz callback-i ilə təsdiqlənir.
router.post('/tenders/fee/pay', inquiryLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const amount = await feeAmount('TENDER');
    if (amount <= 0) { res.status(400).json({ success: false, message: 'Hazırda sorğu açmaq pulsuzdur — ödəniş tələb olunmur.' }); return; }
    const st = await feeState(req.adminId!, 'TENDER');
    if (st.paid) { res.status(400).json({ success: false, code: 'ALREADY_PAID', message: 'Ödənilmiş sorğu haqqınız var — sorğunu göndərə bilərsiniz.' }); return; }
    const pay = await createGatewayPayment({
      amount, reference: `TF${req.adminId}-${Date.now()}`,
      title: 'Alış sorğusu haqqı',
      description: 'Bir alış sorğusunun açılması — birdəfəlik haqq',
      callbackBase: PUBLIC_BACKEND_URL, language: 'az',
    });
    await prisma.businessFee.create({
      data: { userId: req.adminId!, amount, status: 'UNPAID', purpose: 'TENDER', gatewayProvider: pay.provider, gatewayRef: pay.ref, gatewayOrderId: pay.gatewayOrderId, gatewayPassword: pay.password },
    });
    res.json({ success: true, amount, redirectUrl: pay.redirectUrl, reference: pay.ref });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/similar?title=&categories=[JSON]&city= — eyni məhsul üçün açıq alış sorğuları (pulsuz qoşulmaq üçün).
router.get('/tenders/similar', async (req: Request, res: Response) => {
  try {
    const title = String(req.query.title || '').trim(), categories = requestCategories(req.query), city = String(req.query.city || '');
    if (title.length < 3 || !categories.length || !city) { res.json({ success: true, tenders: [] }); return; }
    const me = viewer(req);
    const rows = await similarTenders(title, categories, city, me);
    res.json({ success: true, tenders: rows.map((t) => card(t, me)) });
  } catch {
    res.json({ success: true, tenders: [] });
  }
});

// GET /tenders/reach?kind=&categories=[JSON]&city= — göndərməzdən əvvəl: sorğu neçə obyektə çatacaq.
router.get('/tenders/reach', async (req: Request, res: Response) => {
  try {
    const categories = requestCategories(req.query);
    const city = String(req.query.city || '');
    if (!categories.length || !city) { res.json({ success: true, city: 0, country: 0 }); return; }
    const kind = String(req.query.kind || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    res.json({ success: true, ...(await tenderReach(kind, categories, city, viewer(req))) });
  } catch {
    res.json({ success: true, city: 0, country: 0 });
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
    if (req.query.category) { const c = matchingCategories([String(req.query.category)]); where.OR = [{ category: { in: c } }, { categories: { hasSome: c } }]; }
    const rows = await prisma.tender.findMany({ where, include: { bids: true, joins: true }, orderBy: { endsAt: 'asc' }, take: 60 });
    res.json({ success: true, tenders: rows.map((t) => card(t, me)) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// GET /tenders/my — mənim sorğularım (alıcı / satan tərəfin paneli).
router.get('/tenders/my', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    await settleDueTenders();
    // Öz sorğularım + birgə alış üçün qoşulduqlarım.
    const rows = await prisma.tender.findMany({ where: { OR: [{ ownerId: req.adminId! }, { joins: { some: { userId: req.adminId! } } }] }, include: { bids: true, joins: true }, orderBy: { createdAt: 'desc' }, take: 100 });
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
      include: { bids: true, joins: true, targets: { where: { userId: me }, select: { seen: true } } },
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

// ── AVTO-TƏKLİF QAYDALARI ── (bax: services/tender.ts → autoBidOnCreate / resolveAutoBids)
function autoRuleData(b: any): { data?: { keywords: string; category: string; startPrice: number; minPrice: number; step: number; condition: string; warranty: string; delivery: boolean; message: string | null }; error?: string } {
  const keywords = String(b?.keywords || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const category = String(b?.category || '');
  const startPrice = Math.round(Number(b?.startPrice) * 100) / 100, minPrice = Math.round(Number(b?.minPrice) * 100) / 100;
  const step = Math.round((Number(b?.step) || TENDER_AUTO_STEP) * 100) / 100;
  if (keywords.length < 3) return { error: 'Məhsulun adını yazın (məs. iphone 17 pro max)' };
  if (!STORE_CATEGORIES.includes(category)) return { error: 'Mağaza tipini seçin' };
  if (!(startPrice > 0) || !(minPrice > 0)) return { error: 'Normal və minimum qiyməti yazın' };
  if (minPrice > startPrice) return { error: 'Minimum qiymət normal qiymətdən yuxarı ola bilməz' };
  if (step < TENDER_MIN_STEP || step > startPrice) return { error: `Addım ən azı ${TENDER_MIN_STEP} ₼ olmalıdır` };
  const condition = String(b?.condition || 'NEW').toUpperCase() === 'USED' ? 'USED' : 'NEW';
  const warranty = BID_WARRANTIES.includes(String(b?.warranty || '').toUpperCase()) ? String(b.warranty).toUpperCase() : 'NONE';
  return { data: { keywords, category, startPrice, minPrice, step, condition, warranty, delivery: b?.delivery === true || b?.delivery === 'true', message: String(b?.message || '').trim().slice(0, 500) || null } };
}

router.get('/tenders/auto-rules', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const rules = await prisma.tenderAutoRule.findMany({ where: { userId: req.adminId! }, orderBy: { id: 'desc' } });
    res.json({ success: true, rules, max: TENDER_AUTO_RULES_MAX });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

router.post('/tenders/auto-rules', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { data, error } = autoRuleData(req.body);
    if (!data) { res.status(400).json({ success: false, message: error }); return; }
    // Avto-təklif yalnız sorğu ala bilən satıcı üçün işləyir — bu kateqoriyada obyekti olmalıdır.
    if (!(await hasObjectFor(req.adminId!, 'activityAreas', [data.category]))) { fail(res, { needsObject: true, message: `Avto-təklif üçün «${data.category}» tipində obyektiniz olmalıdır (mağaza və ya təsdiqlənmiş şəxsi obyekt)` }); return; }
    const count = await prisma.tenderAutoRule.count({ where: { userId: req.adminId! } });
    if (count >= TENDER_AUTO_RULES_MAX) { res.status(400).json({ success: false, message: `Ən çox ${TENDER_AUTO_RULES_MAX} qayda yaratmaq olar` }); return; }
    const rule = await prisma.tenderAutoRule.create({ data: { ...data, userId: req.adminId! } });
    res.status(201).json({ success: true, rule });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

router.put('/tenders/auto-rules/:rid', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.rid));
    const own = await prisma.tenderAutoRule.findFirst({ where: { id, userId: req.adminId! }, select: { id: true } });
    if (!own) { res.status(404).json({ success: false, message: 'Qayda tapılmadı' }); return; }
    if (Object.keys(req.body || {}).length === 1 && typeof req.body.isActive === 'boolean') {
      res.json({ success: true, rule: await prisma.tenderAutoRule.update({ where: { id }, data: { isActive: req.body.isActive } }) }); return;
    }
    const { data, error } = autoRuleData(req.body);
    if (!data) { res.status(400).json({ success: false, message: error }); return; }
    res.json({ success: true, rule: await prisma.tenderAutoRule.update({ where: { id }, data }) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

router.delete('/tenders/auto-rules/:rid', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const done = await prisma.tenderAutoRule.deleteMany({ where: { id: parseInt(String(req.params.rid)), userId: req.adminId! } });
    if (!done.count) { res.status(404).json({ success: false, message: 'Qayda tapılmadı' }); return; }
    res.json({ success: true });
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
    const t = await prisma.tender.findUnique({ where: { id }, include: { bids: true, joins: true, questions: { orderBy: { createdAt: 'asc' } } } });
    if (!t) { res.status(404).json({ success: false, message: 'Sorğu tapılmadı' }); return; }
    const isOwner = me === t.ownerId;
    const live: BidRow[] = t.bids.filter((b) => b.status === 'ACTIVE' || b.status === 'WON' || b.status === 'LOST');
    const ranked = rankBids(t.kind, live);

    // Sahib təklif verənin ADINI, reytinqini və etibarını görür (nömrəsini yox); rəqiblər bir-birini anonim görür.
    let names = new Map<number, { name: string; avgRating: number | null; ratingCount: number; store: string | null }>();
    if (isOwner && ranked.length) {
      const users = await prisma.user.findMany({
        where: { id: { in: ranked.map((b) => b.bidderId) } },
        select: { id: true, name: true, avgRating: true, ratingCount: true, businesses: { where: { isActive: true }, select: { name: true }, take: 1 } },
      });
      names = new Map(users.map((u) => [u.id, { name: u.name, avgRating: u.avgRating, ratingCount: u.ratingCount, store: u.businesses[0]?.name || null }]));
    }
    // Etibar: sahibinki hamıya görünür (satıcı boş sorğuya vaxt itirməsin), təklif verənlərinki — sahibə.
    const trust = await trustOf([t.ownerId, ...(isOwner ? ranked.map((b) => b.bidderId) : [])]);
    const listingIds = ranked.map((b) => b.listingId).filter((x): x is number => !!x);
    const listings = listingIds.length ? await prisma.listing.findMany({ where: { id: { in: listingIds } }, select: { id: true, title: true, images: true, businessId: true, businessObjectId: true } }) : [];
    const lmap = new Map(listings.map((l) => [l.id, l]));

    const selecting = t.status === 'SELECTING';
    let activeRank = 0;
    const bids = ranked.map((b, i) => {
      const mine = me === b.bidderId;
      const l = b.listingId ? lmap.get(b.listingId) : null;
      const n = names.get(b.bidderId);
      if (b.status === 'ACTIVE') activeRank += 1;
      return {
        id: b.id, rank: i + 1, price: b.price, status: b.status, mine, updatedAt: b.updatedAt,
        // Şərtlər hamıya görünür (rəqib də müqayisə edə bilsin); mesaj, şəkil və elan — yalnız sahibə və müəllifə.
        condition: b.condition, warranty: b.warranty, delivery: b.delivery,
        // Avto-endirmənin minimumu yalnız təklifin öz müəllifinə görünür.
        autoMin: mine ? b.autoMin : null, autoStep: mine ? b.autoStep : null,
        message: isOwner || mine ? b.message : null,
        images: isOwner || mine ? b.images : [],
        listing: (isOwner || mine) && l ? { id: l.id, title: l.title, image: l.images?.[0] || null, online: !!(l.businessId || l.businessObjectId) } : null,
        bidder: isOwner && n ? { id: b.bidderId, name: n.store || n.name, avgRating: n.avgRating, ratingCount: n.ratingCount, ...(trust.get(b.bidderId) || { done: 0, strikes: 0 }) } : null,
        // Sahib: açıq ikən istənilən təklifi, seçim mərhələsində yalnız ilk N təklifi qəbul edə bilər.
        selectable: isOwner && b.status === 'ACTIVE' && (t.status === 'OPEN' || (selecting && activeRank <= TENDER_SELECT_TOP)),
      };
    });
    const iWon = bids.some((b) => b.mine && b.status === 'WON');
    const ownerTotal = await prisma.tender.count({ where: { ownerId: t.ownerId } });
    res.json({
      success: true,
      tender: {
        ...card(t, me), winnerBidId: t.winnerBidId, priceOfferId: isOwner || iWon ? t.priceOfferId : null, extendedCount: t.extendedCount,
        // Birgə alışa qoşulan qalibdən sonra satıcı ilə söhbətə keçə bilsin (ad və nömrə göstərilmir).
        dealSellerId: t.status === 'AWARDED' && t.kind === 'BUY' && t.joins.some((j) => j.userId === me) ? (t.bids.find((b) => b.id === t.winnerBidId)?.bidderId ?? null) : null,
        owner: { total: ownerTotal, ...(trust.get(t.ownerId) || { done: 0, strikes: 0 }) },
        // BUY sorğusuna təklif/sual üçün bu kateqoriyada obyekt lazımdır.
        canOffer: !me || isOwner ? false : t.kind === 'SELL' ? true : await hasObjectFor(me, 'activityAreas', tenderCategories(t)),
      },
      bids,
      questions: t.questions.map((q) => ({ id: q.id, text: q.text, answer: q.answer, mine: me === q.askerId, createdAt: q.createdAt, answeredAt: q.answeredAt })),
      rules: { snipeMinutes: TENDER_SNIPE_MINUTES, minStep: TENDER_MIN_STEP, selectTop: TENDER_SELECT_TOP, selectHours: TENDER_SELECT_HOURS, maxQuestions: TENDER_MAX_QUESTIONS },
    });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/bid — təklif ver / dəyiş. Qiymət + şərtlər (vəziyyət, zəmanət, çatdırılma) + 3-ə qədər şəkil.
router.post('/tenders/:id/bid', inquiryLimiter, adminAuth, upload.array('images', 3), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const b = req.body || {};
    const files = (req.files as Express.Multer.File[]) || [];
    const r = await placeBid(id, req.adminId!, {
      price: Number(b.price), message: b.message, listingId: b.listingId ? Number(b.listingId) : null,
      condition: b.condition, warranty: b.warranty, delivery: b.delivery === '1' || b.delivery === 'true' || b.delivery === true,
      images: files.map((f) => f.filename),
      autoMin: b.autoMin ? Number(b.autoMin) : null, autoStep: b.autoStep ? Number(b.autoStep) : null,
    });
    res.json({ success: true, bid: { id: r.bid.id, price: r.bid.price }, endsAt: r.endsAt });
  } catch (e: any) {
    fail(res, e);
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

// POST /tenders/:id/accept/:bidId — sahib qalibi seçir: vaxt bitmədən istənilən təklifi,
// vaxt bitəndən sonra (SELECTING) yalnız ilk N təklifdən birini.
router.post('/tenders/:id/accept/:bidId', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const bidId = parseInt(String(req.params.bidId));
    const t = await prisma.tender.findUnique({ where: { id }, include: { bids: { where: { status: 'ACTIVE' } } } });
    if (!t || t.ownerId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    if (t.status !== 'OPEN' && t.status !== 'SELECTING') { res.status(400).json({ success: false, message: 'Bu sorğu artıq bağlanıb' }); return; }
    const place = rankBids(t.kind, t.bids).findIndex((b) => b.id === bidId);
    if (place < 0) { res.status(404).json({ success: false, message: 'Təklif tapılmadı' }); return; }
    if (t.status === 'SELECTING' && place >= TENDER_SELECT_TOP) { res.status(400).json({ success: false, message: `Yalnız ilk ${TENDER_SELECT_TOP} təklifdən birini seçə bilərsiniz` }); return; }
    const r = await awardTender(id, bidId, t.status === 'OPEN');
    if (!r) { res.status(400).json({ success: false, message: 'Bu sorğu artıq bağlanıb' }); return; }
    res.json({ success: true, ...r });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/deal { result: 'done' | 'failed' } — söhbətdə tamamlanan sövdələşmənin nəticəsi.
router.post('/tenders/:id/deal', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const result = req.body?.result === 'done' ? 'done' : req.body?.result === 'failed' ? 'failed' : null;
    if (!result) { res.status(400).json({ success: false, message: 'Nəticəni seçin' }); return; }
    res.json({ success: true, ...(await reportDeal(parseInt(String(req.params.id)), req.adminId!, result)) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/repeat — bitmiş sorğunu eyni şərtlərlə yenidən göndər.
router.post('/tenders/:id/repeat', inquiryLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const old = await prisma.tender.findFirst({ where: { id, ownerId: req.adminId! }, select: { kind: true } });
    if (!old) { res.status(404).json({ success: false, message: 'Sorğu tapılmadı' }); return; }
    // Təkrar göndəriş də yeni sorğudur — alış üçün haqq tələb olunur.
    const fee = old.kind === 'BUY' ? await consumeFee(req.adminId!, null, 'TENDER') : { ok: true, feeId: null };
    if (!fee.ok) { res.status(402).json({ success: false, needsFee: true, amount: await feeAmount('TENDER'), message: 'Sorğunu yenidən göndərmək üçün sorğu haqqını ödəyin' }); return; }
    try {
      const { tender, targetCount } = await repeatTender(id, req.adminId!);
      res.status(201).json({ success: true, tender: card({ ...tender, bids: [] }, req.adminId!), targetCount });
    } catch (e) {
      await reopenFee(fee.feeId);
      throw e;
    }
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/join { quantity } — BİRGƏ ALIŞ: açıq alış sorğusuna pulsuz qoşul (və ya sayı dəyiş).
router.post('/tenders/:id/join', inquiryLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, ...(await joinTender(parseInt(String(req.params.id)), req.adminId!, req.body?.quantity)) });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});
router.delete('/tenders/:id/join', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    await leaveTender(parseInt(String(req.params.id)), req.adminId!);
    res.json({ success: true });
  } catch (e: any) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// POST /tenders/:id/questions { text } — təklifdən əvvəl anonim sual.
router.post('/tenders/:id/questions', inquiryLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const q = await askQuestion(parseInt(String(req.params.id)), req.adminId!, req.body?.text);
    res.status(201).json({ success: true, question: { id: q.id } });
  } catch (e: any) {
    fail(res, e);
  }
});

// POST /tenders/:id/questions/:qid/answer { answer } — sorğu sahibinin cavabı (hamı görür).
router.post('/tenders/:id/questions/:qid/answer', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    await answerQuestion(parseInt(String(req.params.id)), parseInt(String(req.params.qid)), req.adminId!, req.body?.answer);
    res.json({ success: true });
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
