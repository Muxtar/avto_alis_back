import express, { Request, Response, NextFunction } from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import { initCallSignaling } from './services/callSignaling';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import authRoutes from './routes/auth';
import verifyRoutes from './routes/verify';
import listingsRoutes from './routes/listings';
import vipRoutes from './routes/vip';
import homeAdsRoutes from './routes/homeAds';
import installmentRoutes from './routes/installment';
import offerRoutes from './routes/offers';
import professionDiscountRoutes from './routes/professionDiscount';
import proGroupRoutes from './routes/proGroups';
import receiptRoutes from './routes/receipts';
import inviteRoutes from './routes/invites';
import { migrateReferralPrograms } from './services/referral';
import adminRoutes from './routes/admin';
import userRoutes from './routes/user';
import messageRoutes from './routes/messages';
import groupRoutes from './routes/groups';
import cartRoutes from './routes/cart';
import courierRoutes from './routes/courier';
import inquiryRoutes from './routes/inquiry';
import tenderRoutes from './routes/tenders';
import { startTenderJob } from './services/tender';
import favoritesRoutes from './routes/favorites';
import addressesRoutes from './routes/addresses';
import promoRoutes from './routes/promo';
import ratingsRoutes from './routes/ratings';
import reviewsRoutes from './routes/reviews';
import notificationsRoutes from './routes/notifications';
import sellerRoutes from './routes/seller';
import searchRoutes from './routes/search';
import paymentRoutes from './routes/payment';
import consultationsRoutes from './routes/consultations';
import referralRoutes from './routes/referral';
import complaintsRoutes from './routes/complaints';
import businessRoutes from './routes/business';
import bookingsRoutes from './routes/bookings';
import yangoRoutes from './routes/yango';
import groupBuyRoutes from './routes/groupBuy';
import legalRoutes from './routes/legal';
import veriffRoutes from './routes/veriff';
import contactsRoutes from './routes/contacts';
import statusRoutes from './routes/statuses';
import chatArchiveRoutes from './routes/chatArchive';
import bannersRoutes from './routes/banners';
import aiRoutes from './routes/ai';
import contentRoutes from './routes/content';
import supportRoutes from './routes/support';
import outreachRoutes from './routes/outreach';
import externalOfferRoutes from './routes/externalOffers';
import tenderOutreachRoutes from './routes/tenderOutreach';
import mediaRoutes from './routes/media';
import ogRoutes from './routes/og';
import { auditMiddleware } from './services/auditLog';
import { startOrderExpiryJob } from './services/orderExpiry';
import { startYangoWatcher } from './routes/yango';
import { seedLegalDocuments } from './services/legal';

const app = express();
const PORT = process.env.PORT || 5001;

// Fix #17: CORS - env-based config with safe defaults for production domains
// Production domain-ləri (tradixai.io) və local development origin-ləri həmişə icazəlidir.
// Əlavə origin-lər `CORS_ORIGINS` env variable ilə vergüllə ayrılaraq əlavə edilə bilər.
const defaultOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'https://tradixai.io',
  'https://www.tradixai.io',
];

const envOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
  : [];

// Dedupe
const allowedOrigins = Array.from(new Set([...defaultOrigins, ...envOrigins]));

// Railway preview/production domain-lərini regex ilə icazə ver (məs. *.up.railway.app)
const allowedOriginPatterns: RegExp[] = [
  /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/i,
];

const corsOptions = {
  origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
    // Origin yoxdursa (server-to-server, curl) icazə ver
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    if (allowedOriginPatterns.some((re) => re.test(origin))) return cb(null, true);
    return cb(new Error(`CORS blocked: ${origin}`), false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
// Security headers (X-Frame-Options, X-Content-Type-Options, Strict-Transport-Security, etc.)
// crossOriginResourcePolicy disabled because we serve uploads to the frontend on a different origin.
app.use(helmet({ crossOriginResourcePolicy: false }));
// rawBody — webhook HMAC imza yoxlamaları üçün (Veriff və s.).
app.use(express.json({ limit: '1mb', verify: (req: any, _res, buf) => { req.rawBody = buf; } }));

// Şəkillər servis edilən qovluq — upload.ts ilə eyni məntiq (Railway Volume
// mount ediləndə RAILWAY_VOLUME_MOUNT_PATH avtomatik istifadə olunur).
const uploadsDir =
  process.env.UPLOADS_DIR ||
  (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'uploads') : path.join(__dirname, '../uploads'));
fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

// Admin audit jurnalı — bütün admin mutasiyalarını avtomatik qeyd edir.
app.use(auditMiddleware);

app.use('/api', legalRoutes);   // hüquqi sənədlər + qəbul qeydi
app.use('/api', authRoutes);
app.use('/api', verifyRoutes);
app.use('/api', listingsRoutes);
app.use('/api', vipRoutes);
app.use('/api', homeAdsRoutes);
app.use('/api', installmentRoutes);
app.use('/api', offerRoutes);
app.use('/api', professionDiscountRoutes);
app.use('/api', proGroupRoutes);
app.use('/api', receiptRoutes);
app.use('/api', inviteRoutes);
app.use('/api', adminRoutes);
app.use('/api', userRoutes);
app.use('/api', messageRoutes);
app.use('/api', groupRoutes);
app.use('/api', cartRoutes);
app.use('/api', courierRoutes);
app.use('/api', inquiryRoutes);
app.use('/api', tenderRoutes);   // sorğu / təklif (əsas axın)
app.use('/api', favoritesRoutes);
app.use('/api', addressesRoutes);
app.use('/api', promoRoutes);
app.use('/api', ratingsRoutes);
app.use('/api', reviewsRoutes);
app.use('/api', notificationsRoutes);
app.use('/api', sellerRoutes);
app.use('/api', searchRoutes);
app.use('/api', paymentRoutes);
app.use('/api', businessRoutes);
app.use('/api', consultationsRoutes);
app.use('/api', referralRoutes);
app.use('/api', complaintsRoutes);
app.use('/api', bookingsRoutes);
app.use('/api', yangoRoutes);
app.use('/api', groupBuyRoutes);
app.use('/api', veriffRoutes);
app.use('/api', contactsRoutes);
app.use('/api', statusRoutes);   // 24 saatlıq statuslar (çat)
app.use('/api', chatArchiveRoutes);   // çat arxivi (söhbəti siyahıdan gizlətmək)
app.use('/api', bannersRoutes);
app.use('/api', aiRoutes);
app.use('/api', contentRoutes);
app.use('/api', supportRoutes);
app.use('/api', outreachRoutes);
app.use('/api', externalOfferRoutes);
app.use('/api', tenderOutreachRoutes);
app.use('/api', mediaRoutes);
app.use('/api', ogRoutes);   // paylaşım önizləməsi (Open Graph)

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Fix #16: 404 handler - tanimlanmamis route'lar icin
app.use((_req: Request, res: Response) => {
  res.status(404).json({ success: false, message: 'Endpoint tapılmadı' });
});

// Fix #15: Global error handler - yakalanmamis hatalari yakalar
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  console.error(`[${req.method} ${req.path}] Unhandled error:`, err.message, err.code || '');
  // Stack traces only in non-production to avoid leaking internal paths/structure.
  if (process.env.NODE_ENV !== 'production') console.error(err.stack);

  // Multer file size error
  if (err.message?.includes('File too large') || err.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ success: false, message: 'Fayl çox böyükdür (max 5MB)' });
    return;
  }

  // Multer unexpected file
  if (err.code === 'LIMIT_UNEXPECTED_FILE') {
    res.status(400).json({ success: false, message: 'Gözlənilməyən fayl sahəsi' });
    return;
  }

  // Multer file type error
  if (err.message?.includes('resim dosyaları')) {
    res.status(400).json({ success: false, message: err.message });
    return;
  }

  // Filesystem errors (uploads/ yoxdursa)
  if (err.code === 'ENOENT' || err.code === 'EACCES') {
    res.status(500).json({ success: false, message: 'Server fayl sistemi xətası' });
    return;
  }

  // JSON parse error
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ success: false, message: 'Yanlış JSON formatı' });
    return;
  }

  res.status(500).json({ success: false, message: 'Server xətası baş verdi' });
});

// Unhandled promise rejections
process.on('unhandledRejection', (reason: any) => {
  console.error('Unhandled Promise Rejection:', reason);
});

// Backfill expiresAt for legacy listings created before this column existed.
// Idempotent: only updates rows where expiresAt IS NULL.
async function backfillListingExpiresAt() {
  try {
    const prisma = new PrismaClient();
    const updated = await prisma.$executeRaw`UPDATE "Listing" SET "expiresAt" = "createdAt" + INTERVAL '20 days' WHERE "expiresAt" IS NULL`;
    if (updated > 0) console.log(`[startup] Backfilled expiresAt on ${updated} legacy listings`);
    await prisma.$disconnect();
  } catch (err: any) {
    console.error('[startup] expiresAt backfill failed:', err.message);
  }
}

// One-time optimization of legacy uploads: re-encodes oversized / progressive
// images to baseline JPEG (1280px max) so browsers render them fully on first paint.
// Idempotent: skips files already small enough.
async function backfillOptimizeImages() {
  try {
    const dir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(dir)) return;
    const files = await fs.promises.readdir(dir);
    let processed = 0;
    for (const filename of files) {
      if (!/\.(jpe?g|png|webp)$/i.test(filename)) continue;
      const fullPath = path.join(dir, filename);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.size < 200 * 1024) continue;
        const buffer = await fs.promises.readFile(fullPath);
        const meta = await sharp(buffer, { limitInputPixels: 50_000_000 }).metadata();
        const oversized = (meta.width || 0) > 1280 || (meta.height || 0) > 1280;
        const progressive = !!meta.isProgressive;
        if (!oversized && !progressive && stat.size < 400 * 1024) continue;
        const out = await sharp(buffer, { limitInputPixels: 50_000_000 })
          .rotate()
          .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 80, progressive: false, mozjpeg: true })
          .toBuffer();
        await fs.promises.writeFile(fullPath, out);
        processed++;
      } catch (err: any) {
        console.error(`[startup] Could not optimize ${filename}:`, err.message);
      }
    }
    if (processed > 0) console.log(`[startup] Re-encoded ${processed} legacy images to baseline JPEG`);
  } catch (err: any) {
    console.error('[startup] image backfill failed:', err.message);
  }
}

// HTTP server — socket.io (səsli/görüntülü zəng siqnalları) eyni portda işləyir.
const server = http.createServer(app);
initCallSignaling(server, allowedOrigins);

// Admin bootstrap — env-lə idarə olunur (məlumatları SİLMİR, yalnız admin yaradır/sıfırlayır).
// Railway-də ADMIN_BOOTSTRAP_USER + ADMIN_BOOTSTRAP_PASS qoyub yenidən deploy edin.
async function ensureAdmin() {
  const user = process.env.ADMIN_BOOTSTRAP_USER;
  const pass = process.env.ADMIN_BOOTSTRAP_PASS;
  if (!user || !pass) return;
  const prisma = new PrismaClient();
  try {
    const hash = await bcrypt.hash(pass, 10);
    const existing = await prisma.user.findFirst({ where: { name: user } });
    if (existing) {
      await prisma.user.update({ where: { id: existing.id }, data: { role: 'ADMIN', password: hash, verified: true } });
      console.log(`[admin] '${user}' admin kimi yeniləndi (parol sıfırlandı).`);
    } else {
      await prisma.user.create({ data: { name: user, phone: `admin-${Date.now()}`, type: 'CAR_OWNER', role: 'ADMIN', password: hash, verified: true, profileComplete: true } });
      console.log(`[admin] '${user}' admin yaradıldı.`);
    }
  } catch (e: any) {
    console.error('[admin] bootstrap xətası:', e?.message);
  } finally {
    await prisma.$disconnect();
  }
}

// ADMIN_PHONES env-dəki nömrələrə uyğun istifadəçilərə admin rolu ver — startup-da.
// Beləliklə həmin nömrə ilə normal giriş də dərhal admin panelə çıxış verir.
async function ensureAdminPhones() {
  const phones = (process.env.ADMIN_PHONES || '').split(',').map((s) => s.replace(/\D/g, '')).filter((s) => s.length >= 7);
  if (!phones.length) return;
  const prisma = new PrismaClient();
  try {
    for (const p of phones) {
      const tail = p.slice(-9);
      const r = await prisma.user.updateMany({ where: { phone: { contains: tail }, role: { not: 'ADMIN' } }, data: { role: 'ADMIN' } });
      if (r.count) console.log(`[admin] nömrə ${tail} → ${r.count} istifadəçi admin edildi.`);
    }
  } catch (e: any) {
    console.error('[admin] ADMIN_PHONES sync xətası:', e?.message);
  } finally {
    await prisma.$disconnect();
  }
}

// STOK MODELİ v2 — bir dəfəlik keçid. Yeni modeldə stok SATICI TƏSDİQLƏYƏNDƏ
// götürülür (Order.stockCommitted). Köhnə sifarişlərdə bayraq etibarlı deyil:
// nağd sifarişin stoku checkout-da götürülüb, bayraq isə qoyulmayıb. Onları
// «götürülüb» sayırıq ki, təhlükəsizlik şəbəkəsi (syncCommittedStock) və ya
// satıcı təsdiqi stoku İKİNCİ dəfə azaltmasın. İstisna: hələ gözləyən KART
// sifarişi — onun stoku heç vaxt götürülməyib, təsdiqdə götürüləcək.
async function migrateStockModelV2() {
  const prisma = new PrismaClient();
  try {
    const done = await prisma.setting.findUnique({ where: { key: 'stock_model_v2' } });
    if (done) return;
    const r = await prisma.order.updateMany({
      where: { stockCommitted: false, status: { not: 'CANCELLED' }, NOT: { paymentMethod: 'CARD', status: 'PENDING' } },
      data: { stockCommitted: true },
    });
    await prisma.setting.create({ data: { key: 'stock_model_v2', value: new Date().toISOString() } });
    console.log(`[startup] stok modeli v2: ${r.count} köhnə sifariş «stoku götürülüb» işarələndi`);
  } catch (err: any) {
    console.error('[startup] stok modeli v2 keçidi alınmadı:', err.message);
  } finally {
    await prisma.$disconnect();
  }
}

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`CORS origins: ${allowedOrigins.join(', ')}`);
  ensureAdmin();
  ensureAdminPhones();
  backfillListingExpiresAt();
  backfillOptimizeImages();
  // Keçid iş başlamazdan ƏVVƏL bitməlidir (iş stoku sinxronlaşdırır).
  migrateStockModelV2()
    .then(() => migrateReferralPrograms().catch((e) => console.error('[startup] referal keçidi:', e?.message)))
    .finally(() => { startOrderExpiryJob(); startTenderJob(); });   // satıcı təsdiqi timeout → avtomatik refund
  startYangoWatcher();     // Yango statusu + kuryer kodları (səhifə açıq olmasa da)
  seedLegalDocuments();    // hüquqi sənədlər bazada yoxdursa yazılsın
});
