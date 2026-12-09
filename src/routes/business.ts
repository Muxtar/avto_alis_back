import { Router, Request, Response } from 'express';
import { recordSettlement } from '../services/settlement';
import { validateIban } from '../services/iban';
import { Prisma, PrismaClient } from '@prisma/client';
import { commitStockForOrder, restoreStockForOrder } from '../services/refunds';
import { isPickup, onPickupReady, onPickupHandedOver } from '../services/pickupFlow';
import { adminAuth, requirePermission, AuthRequest } from '../middleware/auth';
import { upload, docUpload, UPLOADS_DIR } from '../middleware/upload';
import { processImages } from '../middleware/imageProcess';
import { verifyBusinessAI, BusinessDoc, extractBankAccounts, extractBusinessInfo, nameOverlapScore } from '../services/credentialAI';
import { createPayment as createGatewayPayment } from '../services/paymentGateway';
import { consultationLimiter } from '../middleware/rateLimiter';
import { feeState, feeAmount, consumeFee, releaseFee } from '../services/businessFee';
import fs from 'fs';
import path from 'path';
import { archiveBusinessPayee } from '../services/payoutArchive';
import { pushLive, pushAdmins, pushPublicListings } from '../services/live';
import { STAFF_PERMS, STAFF_ROLES, STAFF_PERM_LABEL, effectivePerms, permsToData, hasObjectPerm, hasBusinessPerm, canManageOrderAsSeller } from '../services/bizAccess';
import { cleanStoreCategories, STORE_CATEGORY_REQUIRED } from '../services/storeCategories';
import { staffWithPerm, objectOfOrder, logStaffActivity } from '../services/staffWork';

const PUBLIC_BACKEND_URL = process.env.PUBLIC_BACKEND_URL || `http://localhost:${process.env.PORT || 5001}`;

// Saxlanmış sənəd faylının (filename) diskdəki tam yolu.
function storedPath(filename: string | null | undefined): string | null {
  if (!filename) return null;
  const p = path.join(UPLOADS_DIR, filename);
  return fs.existsSync(p) ? p : null;
}

const router = Router();
const prisma = new PrismaClient();

// Hər kəsə verilən xüsusi public ID (məs. "TX-7F3K2Q").
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomCode(len = 6): string {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return 'TX-' + s;
}
async function ensurePublicId(userId: number): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { publicId: true } });
  if (u?.publicId) return u.publicId;
  for (let i = 0; i < 6; i++) {
    const code = randomCode();
    try {
      const updated = await prisma.user.update({ where: { id: userId }, data: { publicId: code }, select: { publicId: true } });
      return updated.publicId!;
    } catch { /* unikal toqquşma — yenidən cəhd */ }
  }
  throw new Error('public ID yaradıla bilmədi');
}

// KYC sənədləri üçün multipart sahələri.
const docFields = docUpload.fields([
  { name: 'taxDocImage', maxCount: 1 },
  { name: 'companyDocImage', maxCount: 1 },
  { name: 'powerOfAttorneyImage', maxCount: 1 },
  { name: 'bankDocImage', maxCount: 5 }, // bir neçə bank sənədi
  { name: 'idCardImage', maxCount: 1 },
  { name: 'selfieImage', maxCount: 1 },
]);
function filesOf(req: Request, key: string): Express.Multer.File[] {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  return files?.[key] || [];
}
function fileName(req: Request, key: string): string | null {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  return files?.[key]?.[0]?.filename || null;
}
function filePath(req: Request, key: string): string | null {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  return files?.[key]?.[0]?.path || null;
}

// ==================== İSTİFADƏÇİ: PUBLIC ID ====================
router.get('/me/public-id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const publicId = await ensurePublicId(req.adminId!);
    res.json({ success: true, publicId });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== İSTİFADƏÇİ: BİZNESLƏR ====================

router.get('/me/businesses', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensurePublicId(req.adminId!);
    const businesses = await prisma.business.findMany({
      // Silinmiş biznes istifadəçiyə görünmür; sətir bazada YALNIZ maliyyə
      // tarixçəsi (bizim ona borcumuz) üçün qalır — admin panelində görünür.
      where: { userId: req.adminId, deletedAt: null },
      include: {
        banks: true,
        objects: { include: { _count: { select: { listings: true } } } },
        members: { include: { user: { select: { id: true, name: true, publicId: true } }, object: { select: { id: true, name: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, businesses });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== BİZNES YARATMA HAQQI ====================
// Birdəfəlik ödəniş. Məbləği admin paneldən dəyişilir (`business_fee_azn`).

// Cari vəziyyət — səhifə açılanda göstərmək üçün.
router.get('/me/business-fee', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, ...(await feeState(req.adminId!)) });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Ödənişi başlat — şlüz səhifəsinin linkini qaytarır.
router.post('/me/business-fee/pay', consultationLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    // Kimlik təsdiqlənməyibsə pul almağın mənası yoxdur — onsuz da biznes yarada bilməz.
    const me = await prisma.user.findUnique({ where: { id: req.adminId! }, select: { idVerifyStatus: true } });
    if (me?.idVerifyStatus !== 'APPROVED') {
      res.status(403).json({ success: false, code: 'ID_NOT_VERIFIED', message: 'Əvvəlcə profil səhifəsində kimliyinizi təsdiqləyin — ondan sonra ödəniş edə bilərsiniz.' });
      return;
    }
    const amount = await feeAmount();
    if (amount <= 0) { res.status(400).json({ success: false, message: 'Hazırda biznes yaratmaq pulsuzdur — ödəniş tələb olunmur.' }); return; }

    // Artıq ödənilmiş, istifadə olunmamış haqq varsa ikinci dəfə pul almırıq.
    const st = await feeState(req.adminId!);
    if (st.paid) { res.status(400).json({ success: false, code: 'ALREADY_PAID', message: 'Ödənilmiş haqqınız var — birbaşa biznes yarada bilərsiniz.' }); return; }

    const reference = `BF${req.adminId}-${Date.now()}`;
    const pay = await createGatewayPayment({
      amount, reference,
      title: 'Biznes yaratma haqqı',
      description: 'Biznes hesabının açılması — birdəfəlik haqq',
      callbackBase: PUBLIC_BACKEND_URL, language: 'az',
    });
    await prisma.businessFee.create({
      data: {
        userId: req.adminId!, amount, status: 'UNPAID', purpose: 'BUSINESS',
        gatewayProvider: pay.provider, gatewayRef: pay.ref,
        gatewayOrderId: pay.gatewayOrderId, gatewayPassword: pay.password,
      },
    });
    res.json({ success: true, amount, redirectUrl: pay.redirectUrl, reference: pay.ref });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Vergi sənədindən (şəkil/PDF) şirkət məlumatlarını AI ilə oxu — forma avtomatik dolsun.
router.post('/me/extract-business-info', adminAuth, docUpload.single('doc'), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const file = req.file as Express.Multer.File | undefined;
    if (!file) { res.status(400).json({ success: false, message: 'Sənəd tələb olunur' }); return; }
    const r = await extractBusinessInfo(file.path);
    fs.promises.unlink(file.path).catch(() => {}); // yalnız oxumaq üçün — əsl yükləmə formada olur

    // İstifadəçinin (kimlikdəki) adı şirkətin rəhbəri/sahibi ilə uyğundurmu?
    const me = await prisma.user.findUnique({ where: { id: req.adminId! }, select: { name: true } });
    const userName = (me?.name || '').trim();
    const ownerScore = Math.max(
      nameOverlapScore(userName, r.ownerName || ''),
      nameOverlapScore(userName, r.founderName || ''),
    );
    const isOwner = !!userName && ownerScore >= 0.5;
    const ownerMessage = !r.ok
      ? (r.error || 'Sənəd oxunmadı')
      : isOwner
        ? 'Kimliyiniz şirkətin rəhbəri/sahibi ilə uyğundur.'
        : `Kimliyinizdəki ad ("${userName || '—'}") şirkətin rəhbəri ("${r.ownerName || '—'}") ilə uyğun deyil. Yalnız rəhbər və ya etibarnaməli şəxs biznes yarada bilər.`;

    res.json({ success: true, ...r, userName, isOwner, ownerScore, ownerMessage });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Bank sənədindən (şəkil/PDF) IBAN-ları AI ilə oxu — yükləmədən qabaq göstərmək üçün.
router.post('/me/extract-bank-doc', adminAuth, docUpload.single('doc'), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const file = req.file as Express.Multer.File | undefined;
    if (!file) { res.status(400).json({ success: false, message: 'Sənəd tələb olunur' }); return; }
    const r = await extractBankAccounts(file.path);
    fs.promises.unlink(file.path).catch(() => {});
    res.json({ success: true, accounts: r.accounts, error: r.error });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Yeni biznes (multipart — sənədlər + sahələr + banks JSON)
router.post('/me/businesses', adminAuth, docFields, processImages, async (req: AuthRequest, res: Response) => {
  try {
    // Kimlik + üz təsdiqi olmadan biznes yaratmaq olmaz (profili tamamlamalıdır).
    const me = await prisma.user.findUnique({
      where: { id: req.adminId! },
      select: { idVerifyStatus: true, name: true, idCardImage: true, selfieImage: true, faceMatchScore: true, idAiFaceMatch: true, idAiFaceScore: true },
    });
    // Kimlik TAM TƏSDİQLƏNMİŞ olmalıdır. Əvvəl şərt `!me?.idVerifyStatus` idi —
    // yəni istənilən dolu status keçirdi: Veriff-i sadəcə BAŞLADAN, hətta RƏDD
    // EDİLƏN istifadəçi də biznes yarada bilirdi. Kimlik yoxlaması bu halda
    // heç nə qorumurdu.
    if (me?.idVerifyStatus !== 'APPROVED') {
      const msg = me?.idVerifyStatus === 'PENDING'
        ? 'Kimlik yoxlamanız hələ davam edir. Təsdiqləndikdən sonra biznes yarada biləcəksiniz.'
        : me?.idVerifyStatus === 'REJECTED'
          ? 'Kimlik təsdiqiniz rədd edilib. Profil səhifəsindən yenidən cəhd edin.'
          : 'Biznes yaratmaq üçün əvvəlcə profil səhifəsində kimliyinizi Veriff ilə təsdiqləyin.';
      res.status(403).json({ success: false, code: 'ID_NOT_VERIFIED', message: msg });
      return;
    }
    // ── Birdəfəlik haqq ödənilibmi ──
    // Tez yoxlanılır ki, istifadəçi bütün formanı doldurub sonda «ödə» xəbərini
    // almasın. Haqq real olaraq aşağıda — biznes yarandıqdan sonra xərclənir.
    const fee = await feeState(req.adminId!);
    if (!fee.paid) {
      res.status(402).json({
        success: false, code: 'FEE_REQUIRED', amount: fee.amount,
        message: `Biznes yaratmaq üçün birdəfəlik ${fee.amount.toFixed(2)} AZN ödəniş tələb olunur.`,
      });
      return;
    }

    // Kimlik profildə edilib (Veriff/AI) — biznesdə təkrar kimlik+selfie istənilmir.
    // (Veriff test rejimində APPROVED-a çatmaya bilər — status set olması kifayətdir.)
    const faceOk = (me.faceMatchScore ?? 0) > 0.5 || me.idAiFaceMatch === true || (me.idAiFaceScore ?? 0) > 0.5;
    const identityReusable = me.idVerifyStatus === 'APPROVED' || (!!me.idCardImage && !!me.selfieImage && faceOk);
    const { proofType, name, voen, ownerName, founderName, phone, banks } = req.body;
    // Şirkət məlumatları sənəddən oxunur. Təsisçi sənəddə olmaya bilər — sahibə bərabər götürülür.
    const founder = (founderName?.trim() || ownerName?.trim() || '');
    // Opsional veb-sayt / sosial linklər (boşdursa null)
    const link = (v: any) => { const s = String(v || '').trim(); return s ? s.slice(0, 300) : null; };
    const website = link(req.body.website), instagram = link(req.body.instagram), facebook = link(req.body.facebook), tiktok = link(req.body.tiktok), youtube = link(req.body.youtube), linkedin = link(req.body.linkedin);
    // Şirkət adı/VÖEN/sahibi burada TƏLƏB OLUNMUR — admin sənədlərdən doldurur.
    // İstifadəçi yalnız sənədləri (+ əlaqə/sosial) göndərir → biznes PENDING olur.
    // VÖEN varsa növü son rəqəmindən təyin olunur (1=hüquqi, 2=fiziki),
    // yoxdursa default PHYSICAL — admin sonradan dəyişə bilər.
    const voenDigits = (voen || '').replace(/\D/g, '');
    const kind: 'LEGAL' | 'PHYSICAL' = voenDigits.slice(-1) === '1' ? 'LEGAL' : 'PHYSICAL';
    if (!['TAX_DOC', 'POWER_OF_ATTORNEY'].includes(proofType)) { res.status(400).json({ success: false, message: 'Sənəd növü seçin' }); return; }

    const taxDocImage = fileName(req, 'taxDocImage');
    const companyDocImage = fileName(req, 'companyDocImage');
    const powerOfAttorneyImage = fileName(req, 'powerOfAttorneyImage');
    // Kimlik artıq təsdiqlənibsə profildəki şəkilləri istifadə et; əks halda formdan götür.
    const idCardImage = fileName(req, 'idCardImage') || (identityReusable ? me.idCardImage : null);
    const selfieImage = fileName(req, 'selfieImage') || (identityReusable ? me.selfieImage : null);

    if (proofType === 'TAX_DOC' && !taxDocImage) { res.status(400).json({ success: false, message: 'Vergi qeydiyyatı sənədi tələb olunur' }); return; }
    if (proofType === 'POWER_OF_ATTORNEY' && (!companyDocImage || !powerOfAttorneyImage)) {
      res.status(400).json({ success: false, message: 'Şirkət sənədi və etibarnamə tələb olunur' }); return;
    }
    // Kimlik təkrar yalnız profildə təsdiq yoxdursa tələb olunur.
    if (!identityReusable && (!idCardImage || !selfieImage)) {
      res.status(400).json({ success: false, message: 'Şəxsiyyət vəsiqəsi və selfie tələb olunur' }); return;
    }

    // Bank sənədləri (bir neçə ola bilər) — istifadəçi yükləyir, IBAN-ı ADMIN
    // paneldən sənədə baxıb daxil edir (AI ilə oxuma YOXDUR).
    const bankFiles = filesOf(req, 'bankDocImage');
    if (bankFiles.length === 0) { res.status(400).json({ success: false, message: 'Ən azı bir bank hesabı sənədi tələb olunur' }); return; }
    const bankDocImages = bankFiles.map((f) => f.filename);

    // ---- AI yoxlaması BURADA edilmir (avtomatik yox) ----
    // Sənədlərin AI yoxlaması admin panelin İSTƏYİ ilə (on-demand) aparılır:
    // admin isterse «AI yoxla» düyməsi ilə analiz alır, istəməsə sənədə əl ilə
    // baxıb təsdiqləyir. Biznes həmişə PENDING yaradılır → admin panelə düşür.
    const business = await prisma.business.create({
      data: {
        userId: req.adminId!,
        kind, proofType,
        name: name?.trim() || '', voen: voen?.trim() || '',
        ownerName: ownerName?.trim() || '', founderName: founder,
        phone: phone?.trim() || null,
        website, instagram, facebook, tiktok, youtube, linkedin,
        taxDocImage, companyDocImage, powerOfAttorneyImage,
        bankDocImage: bankDocImages[0] || null, bankDocImages,
        idCardImage, selfieImage,
        // AI sahələri boş — admin paneldə «AI yoxla» ilə doldurulur.
        aiFraudSignals: [],
        autoApproved: false,
        // status: PENDING (default) — admin təsdiq edənə qədər.
      },
    });

    // Haqqı indi xərclə — biznes qeydi artıq var, ona görə hansı biznesə
    // getdiyi yazılır. Xərclənə bilmirsə (nadir yarış: eyni anda iki müraciət
    // bir ödənişi tutmağa çalışıb) biznes geri silinir — ödənişsiz müraciət
    // admin panelə düşməməlidir.
    const spent = await consumeFee(req.adminId!, business.id);
    if (!spent.ok) {
      await prisma.business.delete({ where: { id: business.id } }).catch(() => {});
      res.status(402).json({ success: false, code: 'FEE_REQUIRED', message: 'Ödəniş tapılmadı — biznes yaratma haqqını ödəyin.' });
      return;
    }

    // Admin panelə düşdü — istifadəçiyə "yoxlamaya göndərildi" bildirişi.
    await prisma.notification.create({
      data: { userId: req.adminId!, type: 'SYSTEM', title: 'Biznes yoxlamaya göndərildi', body: `Biznes müraciətiniz admin təsdiqini gözləyir. Təsdiqdən sonra kartla satış mümkün olacaq.`, link: '/business' },
    }).catch(() => {});
    pushAdmins('business', { id: business.id, toast: `Yeni biznes müraciəti: ${business.name}` });

    // Bank hesabları: yalnız əl ilə göndərilənlər (adətən boş — admin sonradan
    // sənədə baxıb IBAN əlavə edir). AI ilə oxuma yoxdur.
    const bankRows: { businessId: number; iban: string; title: string | null; isPrimary: boolean; docImage: string | null }[] = [];
    const seenIban = new Set<string>();
    // Əl ilə əlavə olunanlar (ixtiyari).
    try {
      const arr = banks ? JSON.parse(banks) : [];
      if (Array.isArray(arr)) {
        for (const b of arr) {
          const iban = String(b?.iban || '').replace(/\s+/g, '').toUpperCase();
          if (iban && !seenIban.has(iban)) { seenIban.add(iban); bankRows.push({ businessId: business.id, iban, title: b?.title?.trim() || null, isPrimary: false, docImage: null }); }
        }
      }
    } catch { /* banks formatı yanlışdırsa keç */ }
    // Heç bir primary təyin olunmayıbsa (əsas sənəddə IBAN tapılmadısa) ilk hesabı primary et.
    if (bankRows.length > 0 && !bankRows.some((r) => r.isPrimary)) bankRows[0].isPrimary = true;
    if (bankRows.length > 0) {
      await prisma.bankAccount.createMany({ data: bankRows }).catch(() => {});
    }

    res.status(201).json({
      success: true,
      business,
      autoApproved: false,   // avtomatik təsdiq yoxdur
      pending: true,         // admin təsdiqini gözləyir
      bankAccountsFound: bankRows.length,
    });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Biznesin redaktəsi. Telefon "yüngül" sahədir; lakin KYC kimliyi (ad/sahib/təsisçi)
// dəyişirsə təsdiq etibarsızlaşır → status yenidən PENDING-ə qaytarılır.
// Sübut sənədi/VÖEN/növ dəyişmək üçün biznes silinib yenidən yaradılmalıdır.
router.put('/me/businesses/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id } });
    if (!biz || biz.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const { name, ownerName, founderName, phone } = req.body;
    // Opsional link sahələri (verilibsə yenilə; boş sətir → null)
    const linkFields = ['website', 'instagram', 'facebook', 'tiktok', 'youtube', 'linkedin'] as const;
    const linkData: any = {};
    for (const f of linkFields) if (req.body[f] !== undefined) { const s = String(req.body[f] || '').trim(); linkData[f] = s ? s.slice(0, 300) : null; }
    // KYC kimliyi dəyişdimi?
    const identityChanged =
      (name !== undefined && String(name).trim() !== biz.name) ||
      (ownerName !== undefined && String(ownerName).trim() !== biz.ownerName) ||
      (founderName !== undefined && String(founderName).trim() !== biz.founderName);
    const resetApproval = identityChanged && biz.status === 'APPROVED';
    const updated = await prisma.business.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: String(name).trim() }),
        ...(ownerName !== undefined && { ownerName: String(ownerName).trim() }),
        ...(founderName !== undefined && { founderName: String(founderName).trim() }),
        ...(phone !== undefined && { phone: phone?.trim() || null }),
        ...linkData,
        ...(resetApproval && { status: 'PENDING' as any }),
      },
    });
    // Təsdiq sıfırlandısa və başqa təsdiqli biznes qalmayıbsa — sellerVerified-i geri al.
    if (resetApproval) {
      const stillApproved = await prisma.business.count({ where: { userId: biz.userId, status: 'APPROVED', deletedAt: null } });
      if (stillApproved === 0) {
        await prisma.user.update({ where: { id: biz.userId }, data: { sellerVerified: false } }).catch(() => {});
      }
      pushAdmins('business', { id: updated.id, toast: `Biznes yenidən təsdiq gözləyir: ${updated.name}` });
    }
    res.json({ success: true, business: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Biznes redaktəsi — sənəd (şirkət/vergi + bank) yeniləmə ilə birlikdə (multipart).
// Ad/sahib/təsisçi VƏ YA hər hansı sənəd dəyişsə → biznes yenidən admin təsdiqinə (PENDING).
router.post('/me/businesses/:id/edit', adminAuth, docFields, processImages, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id } });
    if (!biz || biz.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const { name, ownerName, founderName, phone } = req.body;
    const linkFields = ['website', 'instagram', 'facebook', 'tiktok', 'youtube', 'linkedin'] as const;
    const linkData: any = {};
    for (const f of linkFields) if (req.body[f] !== undefined) { const s = String(req.body[f] || '').trim(); linkData[f] = s ? s.slice(0, 300) : null; }
    // Yeni sənədlər (verilibsə)
    const newTax = fileName(req, 'taxDocImage');
    const newCompany = fileName(req, 'companyDocImage');
    const newPoa = fileName(req, 'powerOfAttorneyImage');
    const bankFiles = filesOf(req, 'bankDocImage');
    const newBankDocs = bankFiles.map((f) => f.filename);
    const docsChanged = !!(newTax || newCompany || newPoa || newBankDocs.length);
    const identityChanged =
      (name !== undefined && String(name).trim() !== biz.name) ||
      (ownerName !== undefined && String(ownerName).trim() !== biz.ownerName) ||
      (founderName !== undefined && String(founderName).trim() !== biz.founderName);
    const resetApproval = (identityChanged || docsChanged) && biz.status === 'APPROVED';
    const updated = await prisma.business.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: String(name).trim() }),
        ...(ownerName !== undefined && { ownerName: String(ownerName).trim() }),
        ...(founderName !== undefined && { founderName: String(founderName).trim() }),
        ...(phone !== undefined && { phone: phone?.trim() || null }),
        ...linkData,
        ...(newTax && { taxDocImage: newTax }),
        ...(newCompany && { companyDocImage: newCompany }),
        ...(newPoa && { powerOfAttorneyImage: newPoa }),
        ...(newBankDocs.length && { bankDocImage: newBankDocs[0], bankDocImages: newBankDocs }),
        ...(resetApproval && { status: 'PENDING' as any }),
      },
    });
    if (resetApproval) {
      const stillApproved = await prisma.business.count({ where: { userId: biz.userId, status: 'APPROVED', deletedAt: null } });
      if (stillApproved === 0) await prisma.user.update({ where: { id: biz.userId }, data: { sellerVerified: false } }).catch(() => {});
      pushAdmins('business', { id: updated.id, toast: `Biznes yenidən təsdiq gözləyir: ${updated.name}` });
    }
    res.json({ success: true, business: updated, reApproval: resetApproval });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Biznesi aktiv/deaktiv et
router.patch('/me/businesses/:id/active', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id } });
    if (!biz || biz.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const updated = await prisma.business.update({ where: { id }, data: { isActive: req.body.isActive === true } });
    res.json({ success: true, business: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── İstifadəçi öz biznesini silir ────────────────────────────────────────────
// İKİ HAL VAR:
//  1) Biznes hələ təsdiqlənməyib və heç bir hesablaşma sətri yoxdur →
//     sətir bazadan TAM silinir, ödənilmiş haqq geri açılır.
//  2) Təsdiqlənmiş / satışı olmuş biznes → sətir bazada QALIR (`deletedAt`),
//     saytın heç bir yerində görünmür, elanlar arxivlənir, obyektlər bağlanır.
//     Səbəb: "bizim bu biznesə nə qədər pul borcumuz var" məlumatı
//     SellerLedger.businessId üzərindən gedir. Sətri silsək bu bağ qırılır
//     (FK SetNull) və satıcıya nə qədər köçürməli olduğumuz itir.
//     Silindikdən sonra da admin panelindəki "Biznes hesablaşması" ekranında
//     borc görünür və ödəniş edilə bilir (IBAN da sətirdə qalır).
//
// Bitməmiş sifariş varsa silmək OLMAZ — alıcı ödəyib, malı gözləyir.
router.delete('/me/businesses/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id } });
    if (!biz || biz.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    if (biz.deletedAt) { res.json({ success: true, alreadyDeleted: true }); return; }

    const objects = await prisma.businessObject.findMany({ where: { businessId: id }, select: { id: true } });
    const objectIds = objects.map((o) => o.id);
    const listingFilter = { OR: [{ businessId: id }, ...(objectIds.length ? [{ businessObjectId: { in: objectIds } }] : [])] };

    // Bitməmiş sifarişlər — alıcı ödəyib/gözləyir. Əvvəlcə onlar bağlanmalıdır.
    const openOrders = await prisma.order.count({
      where: {
        status: { notIn: ['DELIVERED', 'CANCELLED'] },
        OR: [{ paymentMethod: { not: 'CARD' } }, { paymentStatus: 'PAID' }],
        items: { some: { listing: listingFilter } },
      },
    });
    if (openOrders > 0) {
      res.status(400).json({
        success: false,
        message: `Bu biznesdə ${openOrders} bitməmiş sifariş var — əvvəlcə onları çatdırın və ya ləğv edin, sonra biznesi silin.`,
      });
      return;
    }

    // Hesablaşma sətirləri — bizim bu biznesə borcumuz (ödənilməmiş qazanc).
    const owedRows = await prisma.sellerLedger.findMany({
      where: { businessId: id, heldByPlatform: true, status: { in: ['PENDING', 'AVAILABLE'] }, clawbackNeeded: false },
      select: { netAmount: true },
    });
    const owed = Math.round(owedRows.reduce((sum, l) => sum + l.netAmount, 0) * 100) / 100;
    const anyLedger = owedRows.length > 0 || (await prisma.sellerLedger.count({ where: { businessId: id } })) > 0;

    // ── HAL 1: təsdiqlənməmiş və maliyyə tarixçəsi olmayan biznes → tam silinir
    if (biz.status !== 'APPROVED' && !anyLedger) {
      const hasListings = await prisma.listing.count({ where: listingFilter });
      if (hasListings > 0) {
        res.status(400).json({ success: false, message: `Bu biznesə bağlı ${hasListings} elan var — əvvəlcə onları silin` });
        return;
      }
      // Ödənilmiş haqq bu biznesə xərclənmişdisə geri açılır — istifadəçi
      // müraciətini ləğv edib yenidən göndərəndə ikinci dəfə ödəmir.
      await releaseFee(id);
      await prisma.business.delete({ where: { id } });
      res.json({ success: true, removed: true, owed: 0 });
      return;
    }

    // ── HAL 2: yumşaq silmə — sətir maliyyə tarixçəsi üçün qalır
    // Ödəniş məlumatının (ad/VÖEN/telefon/IBAN) surətini hesablaşma sətirlərinə
    // yazırıq: sonradan hesab tam silinsə də borcu ödəyə bilək.
    await archiveBusinessPayee(id).catch(() => {});
    const now = new Date();
    const archived = await prisma.$transaction(async (tx) => {
      const del = await tx.listing.updateMany({
        where: { ...listingFilter, status: { not: 'ARCHIVED' } },
        data: { status: 'ARCHIVED', archivedAt: now },
      });
      await tx.businessObject.updateMany({ where: { businessId: id }, data: { deletedAt: now, isActive: false } });
      await tx.business.update({ where: { id }, data: { deletedAt: now, isActive: false } });
      return del.count;
    });
    // Başqa təsdiqlənmiş biznesi qalmadısa satıcı nişanı götürülür.
    const stillApproved = await prisma.business.count({ where: { userId: biz.userId, status: 'APPROVED', deletedAt: null } });
    if (stillApproved === 0) await prisma.user.update({ where: { id: biz.userId }, data: { sellerVerified: false } }).catch(() => {});

    res.json({
      success: true,
      soft: true,
      archivedListings: archived,
      archivedObjects: objectIds.length,
      // Borc qalıbsa istifadəçiyə deyilir: pul silinmədi, ödəniləcək.
      owed,
    });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== BANK HESABLARI ====================
async function ownsBiz(businessId: number, userId: number) {
  const b = await prisma.business.findUnique({ where: { id: businessId }, select: { userId: true } });
  return b?.userId === userId;
}

router.post('/me/businesses/:id/banks', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    if (!(await ownsBiz(businessId, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    // Biznes admin tərəfindən TƏSDİQLƏNMƏYİNCƏ ona obyekt əlavə edilə bilməz.
    // Əvvəl yalnız sahiblik yoxlanırdı: gözləmədə olan biznesə obyekt qurmaq,
    // sonra isə həmin obyektə məhsul bağlamaq mümkün idi.
    const ownerBiz = await prisma.business.findUnique({
      where: { id: businessId },
      select: { status: true, isActive: true, deletedAt: true },
    });
    if (!ownerBiz || ownerBiz.deletedAt) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }
    if (ownerBiz.status !== 'APPROVED') {
      res.status(400).json({ success: false, message: 'Biznes hələ təsdiqlənməyib — təsdiqdən sonra obyekt əlavə edə bilərsiniz' }); return;
    }
    if (!ownerBiz.isActive) {
      res.status(400).json({ success: false, message: 'Biznes deaktivdir — əvvəlcə aktiv edin' }); return;
    }
    const { iban, title } = req.body;
    if (!iban?.trim()) { res.status(400).json({ success: false, message: 'IBAN tələb olunur' }); return; }
    // Səhv IBAN → köçürmə bankda qayıdır və hesablaşma pozulur. Yazılan anda yoxlanır.
    const chk = validateIban(iban);
    if (!chk.ok) { res.status(400).json({ success: false, message: chk.error }); return; }
    const bank = await prisma.bankAccount.create({ data: { businessId, iban: chk.iban, title: title?.trim() || null } });
    res.status(201).json({ success: true, bank });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.patch('/me/banks/:id/active', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const bank = await prisma.bankAccount.findUnique({ where: { id }, include: { business: true } });
    if (!bank || bank.business.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const updated = await prisma.bankAccount.update({ where: { id }, data: { isActive: req.body.isActive === true } });
    res.json({ success: true, bank: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Ödəniş üçün əsas IBAN seç — bu hesabı primary et, digərlərini primary-dən çıxar.
router.patch('/me/banks/:id/primary', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const bank = await prisma.bankAccount.findUnique({ where: { id }, include: { business: true } });
    if (!bank || bank.business.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    await prisma.$transaction([
      prisma.bankAccount.updateMany({ where: { businessId: bank.businessId }, data: { isPrimary: false } }),
      prisma.bankAccount.update({ where: { id }, data: { isPrimary: true, isActive: true } }),
    ]);
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.delete('/me/banks/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const bank = await prisma.bankAccount.findUnique({ where: { id }, include: { business: true } });
    if (!bank || bank.business.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    await prisma.bankAccount.delete({ where: { id } });
    // Silinən primary idisə — qalan aktiv hesablardan birini əsas et.
    if (bank.isPrimary) {
      const next = await prisma.bankAccount.findFirst({ where: { businessId: bank.businessId }, orderBy: { id: 'asc' } });
      if (next) await prisma.bankAccount.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== OBYEKTLƏR ====================

/**
 * OBYEKTİN ƏLAQƏ NÖMRƏSİNİN YOXLANIŞI.
 *
 * Obyektə yazılan nömrə həmin obyektin elanlarına gələn bütün mesajları
 * qəbul edir (messages.ts-dəki yönləndirmə). Ona görə iki şərt vacibdir:
 *
 *   1) Nömrə saytda QEYDİYYATLI olmalıdır — əks halda mesajlar səssizcə
 *      biznes sahibinə düşür və heç kim səbəbini bilmir.
 *   2) Nömrə sahibi həmin biznesin SAHİBİ və ya ÜZVÜ olmalıdır — əks halda
 *      tanımadığın bir adamın nömrəsini yazıb bütün mesajlarını onun
 *      poçtuna yönləndirmək olardı (onun xəbəri olmadan).
 *
 * Uyğunlaşdırma son 9 rəqəm üzrədir — format fərqi (+994 / 0 / boşluq)
 * problem yaratmasın.
 */
async function validateObjectPhone(businessId: number, phone: string | null | undefined):
  Promise<{ ok: true; userId: number | null } | { ok: false; message: string }> {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return { ok: true, userId: null };          // nömrə boş — icazəlidir
  const tail9 = digits.slice(-9);
  if (tail9.length < 7) return { ok: false, message: 'Telefon nömrəsi natamamdır' };

  const rows = await prisma.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT id FROM "User"
               WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = ${tail9}
               LIMIT 1`,
  );
  if (!rows.length) {
    return { ok: false, message: 'Bu nömrə saytda qeydiyyatdan keçməyib. Obyektin əlaqə şəxsi əvvəlcə qeydiyyatdan keçməlidir.' };
  }
  const userId = rows[0].id;

  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { userId: true } });
  if (biz?.userId === userId) return { ok: true, userId };   // biznesin sahibi

  const member = await prisma.businessMember.findFirst({
    where: { businessId, userId, status: 'ACTIVE' },
    select: { id: true },
  });
  if (!member) {
    return { ok: false, message: 'Bu nömrənin sahibi biznesin işçisi deyil. Əvvəlcə onu işçi kimi əlavə edin.' };
  }
  return { ok: true, userId };
}

router.post('/me/businesses/:id/objects', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    if (!(await ownsBiz(businessId, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const { name, phone, address, city, latitude, longitude, activityAreas, buyAreas } = req.body;
    if (!name?.trim() || !address?.trim()) { res.status(400).json({ success: false, message: 'Obyekt adı və ünvanı tələb olunur' }); return; }
    // Hər obyektdə ən azı bir mağaza kateqoriyası olmalıdır — sorğular ona görə paylanır.
    const areas = cleanStoreCategories(activityAreas);
    if (!areas.length) { res.status(400).json({ success: false, message: STORE_CATEGORY_REQUIRED }); return; }
    const chk = await validateObjectPhone(businessId, phone);
    if (!chk.ok) { res.status(400).json({ success: false, message: chk.message }); return; }
    const obj = await prisma.businessObject.create({
      data: {
        businessId,
        name: name.trim(),
        phone: phone?.trim() || null,
        address: address.trim(),
        city: city?.trim() || null,
        latitude: latitude != null ? parseFloat(latitude) : null,
        longitude: longitude != null ? parseFloat(longitude) : null,
        activityAreas: areas,
        buyAreas: cleanStoreCategories(buyAreas),
      },
    });
    pushAdmins('object', { id: obj.id });
    res.status(201).json({ success: true, object: obj });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

async function ownsObject(objectId: number, userId: number) {
  const o = await prisma.businessObject.findUnique({ where: { id: objectId }, include: { business: { select: { userId: true } } } });
  return o && o.business.userId === userId ? o : null;
}

// Obyektin BÜTÜN məhsulları (təsdiq gözləyən, arxivdə, müddəti bitən daxil) —
// biznes kabinetində «biznes → obyekt → məhsullar» baxışı üçün. Sahib və ya
// həmin obyektdə «məhsullar» icazəli işçi.
router.get('/me/objects/:id/listings', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    if (!(await hasObjectPerm(req.adminId!, id, 'listings'))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const listings = await prisma.listing.findMany({
      where: { businessObjectId: id },
      select: { id: true, title: true, price: true, stock: true, images: true, status: true, type: true, archivedAt: true, expiresAt: true, viewCount: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const now = new Date();
    res.json({
      success: true,
      listings: listings.map((l) => ({
        ...l, image: l.images?.[0] || null, images: undefined,
        // Saytda vəziyyəti — bir sözlə.
        state: l.archivedAt ? 'ARCHIVED' : l.status !== 'APPROVED' ? l.status : (l.expiresAt && l.expiresAt < now) ? 'EXPIRED' : (l.type === 'PRODUCT' && l.stock <= 0) ? 'OUT' : 'LIVE',
      })),
    });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

router.put('/me/objects/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const owned = await ownsObject(id, req.adminId!);
    if (!owned) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const { name, phone, address, city, latitude, longitude, activityAreas, buyAreas } = req.body;
    if (activityAreas !== undefined && !cleanStoreCategories(activityAreas).length) { res.status(400).json({ success: false, message: STORE_CATEGORY_REQUIRED }); return; }
    if (phone !== undefined) {
      const chk = await validateObjectPhone(owned.businessId, phone);
      if (!chk.ok) { res.status(400).json({ success: false, message: chk.message }); return; }
    }
    const updated = await prisma.businessObject.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: String(name).trim() }),
        ...(phone !== undefined && { phone: phone?.trim() || null }),
        ...(address !== undefined && { address: String(address).trim() }),
        ...(city !== undefined && { city: city?.trim() || null }),
        ...(latitude !== undefined && { latitude: latitude != null ? parseFloat(latitude) : null }),
        ...(longitude !== undefined && { longitude: longitude != null ? parseFloat(longitude) : null }),
        ...(activityAreas !== undefined && { activityAreas: cleanStoreCategories(activityAreas) }),
        ...(buyAreas !== undefined && { buyAreas: cleanStoreCategories(buyAreas) }),
      },
    });
    res.json({ success: true, object: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── VÖEN-siz ŞƏXSİ OBYEKTLƏR ──
// Fərdi şəxs biznes (VÖEN) açmadan özünə obyekt qeyd edir — əksərən ev ünvanı.
// «Satıram» kateqoriyalarında alış sorğuları, «alıram» kateqoriyalarında satılan mallar ona göndərilir.
// Saxta satıcıların qarşısını almaq üçün şəxsiyyət vəsiqəsinin şəkli tələb olunur və
// admin təsdiqləyənə qədər (status = APPROVED) obyekt işləmir.
const PERSONAL_OBJECT_MAX = 3;
const personalPublic = { id: true, name: true, address: true, city: true, latitude: true, longitude: true, activityAreas: true, buyAreas: true, isActive: true, status: true, rejectionReason: true, createdAt: true } as const;
function personalObjectData(body: any): { data?: { name: string; address: string; city: string; latitude: number | null; longitude: number | null; activityAreas: string[]; buyAreas: string[] }; error?: string } {
  const name = String(body?.name || '').trim().slice(0, 80);
  const address = String(body?.address || '').trim().slice(0, 200);
  const city = String(body?.city || '').trim().slice(0, 60);
  const areas = cleanStoreCategories(body?.activityAreas);
  const buyAreas = cleanStoreCategories(body?.buyAreas);
  if (name.length < 2) return { error: 'Obyektin adını yazın' };
  if (!city) return { error: 'Şəhəri seçin' };
  if (address.length < 3) return { error: 'Ünvanı yazın' };
  if (!areas.length && !buyAreas.length) return { error: 'Ən azı bir kateqoriya seçin — nə satırsınız və ya nə alırsınız' };
  const lat = body?.latitude != null && body.latitude !== '' ? parseFloat(body.latitude) : NaN;
  const lng = body?.longitude != null && body.longitude !== '' ? parseFloat(body.longitude) : NaN;
  return { data: { name, address, city, latitude: Number.isFinite(lat) ? lat : null, longitude: Number.isFinite(lng) ? lng : null, activityAreas: areas, buyAreas } };
}

router.get('/me/personal-objects', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const objects = await prisma.personalObject.findMany({ where: { userId: req.adminId! }, orderBy: { id: 'asc' }, select: personalPublic });
    res.json({ success: true, objects, max: PERSONAL_OBJECT_MAX });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.post('/me/personal-objects', adminAuth, upload.single('idImage'), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const { data, error } = personalObjectData(req.body);
    if (!data) { res.status(400).json({ success: false, message: error }); return; }
    const mine = await prisma.personalObject.findMany({ where: { userId: req.adminId! }, select: { status: true, idImage: true } });
    if (mine.length >= PERSONAL_OBJECT_MAX) { res.status(400).json({ success: false, message: `Ən çox ${PERSONAL_OBJECT_MAX} şəxsi obyekt qeyd etmək olar` }); return; }
    // Şəxsiyyəti artıq təsdiqlənibsə, yeni obyekt üçün vəsiqə təkrar istənilmir.
    const verified = mine.find((o) => o.status === 'APPROVED');
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!verified && !file) { res.status(400).json({ success: false, message: 'Şəxsiyyət vəsiqənizin şəklini əlavə edin — obyekt yoxlamadan sonra aktivləşir' }); return; }
    const object = await prisma.personalObject.create({
      data: { ...data, userId: req.adminId!, idImage: file?.filename || verified?.idImage || null, status: verified ? 'APPROVED' : 'PENDING' },
      select: personalPublic,
    });
    if (!verified) pushAdmins('object', { id: object.id });
    res.status(201).json({ success: true, object });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.put('/me/personal-objects/:id', adminAuth, upload.single('idImage'), processImages, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const own = await prisma.personalObject.findFirst({ where: { id, userId: req.adminId! }, select: { id: true, status: true } });
    if (!own) { res.status(404).json({ success: false, message: 'Obyekt tapılmadı' }); return; }
    // Yalnız aktiv/passiv dəyişirsə, qalan sahələr tələb olunmur.
    if (Object.keys(req.body || {}).length === 1 && typeof req.body.isActive === 'boolean') {
      const object = await prisma.personalObject.update({ where: { id }, data: { isActive: req.body.isActive }, select: personalPublic });
      res.json({ success: true, object }); return;
    }
    const { data, error } = personalObjectData(req.body);
    if (!data) { res.status(400).json({ success: false, message: error }); return; }
    // Rədd edilmiş obyektə yeni vəsiqə şəkli yüklənəndə yenidən yoxlamaya gedir.
    const file = (req as any).file as Express.Multer.File | undefined;
    const recheck = file && own.status !== 'APPROVED' ? { idImage: file.filename, status: 'PENDING', rejectionReason: null } : {};
    const object = await prisma.personalObject.update({ where: { id }, data: { ...data, ...recheck }, select: personalPublic });
    if (file && own.status !== 'APPROVED') pushAdmins('object', { id });
    res.json({ success: true, object });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.delete('/me/personal-objects/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const done = await prisma.personalObject.deleteMany({ where: { id: parseInt(String(req.params.id)), userId: req.adminId! } });
    if (!done.count) { res.status(404).json({ success: false, message: 'Obyekt tapılmadı' }); return; }
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Admin: şəxsi obyektlərin yoxlanması (vəsiqə şəkli → təsdiq / rədd).
router.get('/admin/personal-objects', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const status = String(req.query.status || '');
    const objects = await prisma.personalObject.findMany({
      where: ['PENDING', 'APPROVED', 'REJECTED'].includes(status) ? { status } : {},
      include: { user: { select: { id: true, name: true, phone: true, tenderStrikes: true } } },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 300,
    });
    res.json({ success: true, objects });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.patch('/admin/personal-objects/:id', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const status = req.body?.status === 'APPROVED' ? 'APPROVED' : req.body?.status === 'REJECTED' ? 'REJECTED' : null;
    if (!status) { res.status(400).json({ success: false, message: 'Qərarı seçin' }); return; }
    const reason = status === 'REJECTED' ? String(req.body?.reason || '').trim().slice(0, 300) || 'Vəsiqə şəkli aydın deyil' : null;
    const object = await prisma.personalObject.update({ where: { id }, data: { status, rejectionReason: reason } });
    const title = status === 'APPROVED' ? `Obyektiniz təsdiqləndi ✅ — «${object.name}»` : `Obyektiniz təsdiqlənmədi — «${object.name}»`;
    const body = status === 'APPROVED' ? 'İndi seçdiyiniz kateqoriyalarda sorğular sizə göndəriləcək və təklif verə bilərsiniz.' : `Səbəb: ${reason}. Vəsiqə şəklini yenidən yükləyə bilərsiniz.`;
    await prisma.notification.create({ data: { userId: object.userId, type: 'INQUIRY', title, body, link: '/sorgu?tab=incoming' } }).catch(() => {});
    pushLive(object.userId, { kind: 'notification', toast: title, tone: status === 'APPROVED' ? 'success' : 'info' });
    res.json({ success: true, object });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.patch('/me/objects/:id/active', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (!(await ownsObject(id, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const updated = await prisma.businessObject.update({ where: { id }, data: { isActive: req.body.isActive === true } });
    res.json({ success: true, object: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.delete('/me/objects/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (!(await ownsObject(id, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    // Obyektin elanları SAHİBSİZ QALMAMALIDIR. FK SetNull olduğu üçün əvvəl
    // elan bazada qalır, obyekt bağı isə silinirdi — nəticədə elan adi şəxsi
    // elan kimi saytda görünməyə davam edirdi. İndi arxivləşdirilir
    // (satış tarixçəsi üçün sətir qalır, saytda görünmür).
    const now = new Date();
    const archived = await prisma.$transaction(async (tx) => {
      const del = await tx.listing.updateMany({
        where: { businessObjectId: id, status: { not: 'ARCHIVED' } },
        data: { status: 'ARCHIVED', archivedAt: now },
      });
      await tx.businessObject.update({ where: { id }, data: { deletedAt: now, isActive: false } });
      return del.count;
    });
    res.json({ success: true, archivedListings: archived });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== SƏLAHİYYƏT VERMƏ (üzvlər) ====================

// Başqa istifadəçiyə (public ID ilə) biznesin/obyektin idarəsini ver.
router.post('/me/businesses/:id/members', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    if (!(await ownsBiz(businessId, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const { publicId, objectId } = req.body;
    if (!publicId?.trim()) { res.status(400).json({ success: false, message: 'İstifadəçi ID-si tələb olunur' }); return; }
    const target = await prisma.user.findUnique({ where: { publicId: publicId.trim() }, select: { id: true } });
    if (!target) { res.status(404).json({ success: false, message: 'Bu ID ilə istifadəçi tapılmadı' }); return; }
    if (target.id === req.adminId) { res.status(400).json({ success: false, message: 'Özünüzü əlavə edə bilməzsiniz' }); return; }
    // objectId verilibsə bu biznesə aid olmalıdır
    let objId: number | null = null;
    if (objectId) {
      const o = await prisma.businessObject.findUnique({ where: { id: parseInt(String(objectId)) }, select: { businessId: true } });
      if (!o || o.businessId !== businessId) { res.status(400).json({ success: false, message: 'Obyekt bu biznesə aid deyil' }); return; }
      objId = parseInt(String(objectId));
    }
    // Eyni işçi BİR NEÇƏ obyektə bağlana bilər («2 mağazada işləyir, 3-cüdə yox»).
    // Artıq rəsmi işçidirsə əlavə obyekt dəvətsiz, dərhal aktiv olur.
    const existingRows = await prisma.businessMember.findMany({ where: { businessId, userId: target.id } });
    if (existingRows.some((e) => e.objectId === objId)) { res.status(400).json({ success: false, message: objId ? 'Bu işçi artıq həmin obyektə bağlıdır' : 'Bu istifadəçi ilə artıq üzvlük/sorğu mövcuddur' }); return; }
    if (existingRows.some((e) => e.objectId === null)) { res.status(400).json({ success: false, message: 'Bu işçi artıq bütün biznesə bağlıdır — obyekti onun sətrindən dəyişin' }); return; }
    if (existingRows.length && !objId) { res.status(400).json({ success: false, message: 'Bu işçi artıq obyektə bağlıdır — «bütün biznes» üçün mövcud sətri dəyişin' }); return; }
    if (existingRows.length && !existingRows.some((e) => e.status === 'ACTIVE')) { res.status(400).json({ success: false, message: 'Bu istifadəçi ilə gözləyən sorğu/dəvət var — əvvəl o tamamlanmalıdır' }); return; }
    const alreadyStaff = existingRows.some((e) => e.status === 'ACTIVE');
    // İcazələr: açıq siyahı → rol şablonu → köhnə bayraqlar (canSell/canBuy).
    const roleKey = typeof req.body.role === 'string' && STAFF_ROLES[req.body.role] ? req.body.role : null;
    const permData = permsToData(
      Array.isArray(req.body.permissions) ? req.body.permissions
        : roleKey ? STAFF_ROLES[roleKey].perms
          : effectivePerms({ permissions: [], canSell: req.body.canSell === undefined ? true : !!req.body.canSell, canBuy: !!req.body.canBuy }),
    );

    const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { name: true } });
    // Dəvət — istifadəçi qəbul edənə qədər PENDING_USER statusunda qalır.
    const member = await prisma.businessMember.create({
      data: {
        businessId, userId: target.id, objectId: objId,
        status: alreadyStaff ? 'ACTIVE' : 'PENDING_USER',
        ...permData, role: roleKey,
      },
      include: { user: { select: { id: true, name: true, publicId: true } }, object: { select: { id: true, name: true } } },
    });
    if (alreadyStaff) {
      pushLive(target.id, { kind: 'business', toast: `«${biz?.name || 'Biznes'}»: sizə yeni obyekt həvalə olundu`, tone: 'info' });
    } else {
      await prisma.notification.create({
        data: { userId: target.id, type: 'SYSTEM', title: 'İşçi dəvəti', body: `«${biz?.name || 'Biznes'}» sizi işçi kimi əlavə etmək istəyir. Profilinizdən qəbul edin.`, link: '/profile' },
      }).catch(() => {});
      pushLive(target.id, { kind: 'business', toast: `«${biz?.name || 'Biznes'}» sizi işçi kimi dəvət edir`, tone: 'info' });
    }
    res.status(201).json({ success: true, member });
  } catch (error: any) {
    if (error?.code === 'P2002') { res.status(400).json({ success: false, message: 'Bu istifadəçi artıq əlavə edilib' }); return; }
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== İŞÇİLİK (sorğu/qəbul axını) ====================

// Biznes axtarışı — ad və ya VÖEN ilə (işçi öz şirkətini tapmaq üçün).
router.get('/businesses/search', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) { res.json({ success: true, businesses: [] }); return; }
    const businesses = await prisma.business.findMany({
      where: {
        status: 'APPROVED', isActive: true, deletedAt: null,
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { voen: { contains: q } },
        ],
      },
      select: { id: true, name: true, voen: true, userId: true, _count: { select: { objects: true } } },
      take: 10,
    });
    res.json({ success: true, businesses });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// İstifadəçi → biznesə "mən sizin işçinizəm" sorğusu göndərir.
router.post('/businesses/:id/join-request', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { userId: true, name: true, status: true, isActive: true, deletedAt: true } });
    if (!biz || biz.deletedAt || biz.status !== 'APPROVED' || !biz.isActive) { res.status(404).json({ success: false, message: 'Biznes tapılmadı və ya aktiv deyil' }); return; }
    if (biz.userId === req.adminId) { res.status(400).json({ success: false, message: 'Öz biznesinizə sorğu göndərə bilməzsiniz' }); return; }
    const existing = await prisma.businessMember.findFirst({ where: { businessId, userId: req.adminId! } });
    if (existing) {
      const msg = existing.status === 'ACTIVE' ? 'Artıq bu biznesin işçisisiniz' : 'Bu biznesə artıq sorğu/dəvət mövcuddur';
      res.status(400).json({ success: false, message: msg }); return;
    }
    // İşçi sorğusu — sahib qəbul edənə qədər səlahiyyətsiz.
    const member = await prisma.businessMember.create({
      data: { businessId, userId: req.adminId!, status: 'PENDING_BUSINESS', canSell: false, canBuy: false },
    });
    const me = await prisma.user.findUnique({ where: { id: req.adminId! }, select: { name: true } });
    await prisma.notification.create({
      data: { userId: biz.userId, type: 'SYSTEM', title: 'Yeni işçi sorğusu', body: `${me?.name || 'Bir istifadəçi'} «${biz.name}» biznesinin işçisi olduğunu bildirir. Biznes səhifəsindən təsdiqləyin.`, link: '/business' },
    }).catch(() => {});
    pushLive(biz.userId, { kind: 'business', toast: `Yeni işçi sorğusu: ${me?.name || 'istifadəçi'}`, tone: 'info' });
    pushLive(req.adminId!, { kind: 'business' });   // işçinin başqa açıq cihazı / tabı
    res.status(201).json({ success: true, member });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Sahib: işçi sorğusunu qəbul/rədd et və ya səlahiyyətləri dəyiş.
router.put('/me/businesses/:id/members/:memberId', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    if (!(await ownsBiz(businessId, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const memberId = parseInt(req.params.memberId);
    const m = await prisma.businessMember.findUnique({ where: { id: memberId }, include: { business: { select: { name: true } } } });
    if (!m || m.businessId !== businessId) { res.status(404).json({ success: false, message: 'Üzv tapılmadı' }); return; }

    const action = String(req.body.action || '');
    if (action === 'reject') {
      await prisma.businessMember.delete({ where: { id: memberId } });
      if (m.status === 'PENDING_BUSINESS') {
        await prisma.notification.create({
          data: { userId: m.userId, type: 'SYSTEM', title: 'İşçi sorğusu rədd edildi', body: `«${m.business.name}» işçi sorğunuzu təsdiqləmədi.`, link: '/profile' },
        }).catch(() => {});
      }
      pushLive(m.userId, { kind: 'business', toast: m.status === 'PENDING_BUSINESS' ? `«${m.business.name}» işçi sorğunuzu təsdiqləmədi` : undefined, tone: 'error' });
      res.json({ success: true, removed: true }); return;
    }

    const data: any = {};
    if (action === 'accept') {
      if (m.status !== 'PENDING_BUSINESS') { res.status(400).json({ success: false, message: 'Bu sorğu təsdiq gözləmir' }); return; }
      data.status = 'ACTIVE';
      await prisma.notification.create({
        data: { userId: m.userId, type: 'SYSTEM', title: 'İşçi sorğusu qəbul edildi', body: `«${m.business.name}» sizi rəsmi işçi kimi təsdiqlədi.`, link: '/profile' },
      }).catch(() => {});
    }
    // İcazə dəyişiklikləri (yalnız sahib). Yeni: açıq icazə siyahısı və ya rol
    // şablonu. Köhnə canSell/canBuy açarları da qəbul olunur (iOS / köhnə səhifə).
    if (Array.isArray(req.body.permissions) || (typeof req.body.role === 'string' && STAFF_ROLES[req.body.role])) {
      const roleKey = typeof req.body.role === 'string' && STAFF_ROLES[req.body.role] ? req.body.role : null;
      Object.assign(data, permsToData(Array.isArray(req.body.permissions) ? req.body.permissions : STAFF_ROLES[roleKey!].perms));
      data.role = roleKey;
    } else if (req.body.canSell !== undefined || req.body.canBuy !== undefined) {
      const cur = new Set(effectivePerms(m));
      if (req.body.canSell !== undefined) for (const k of ['listings', 'orders']) { if (req.body.canSell) cur.add(k); else cur.delete(k); }
      if (req.body.canBuy !== undefined) { if (req.body.canBuy) cur.add('buy'); else cur.delete('buy'); }
      Object.assign(data, permsToData(Array.from(cur)));
      data.role = null;
    }
    if (req.body.objectId !== undefined) {
      if (req.body.objectId === null || req.body.objectId === '') data.objectId = null;
      else {
        const o = await prisma.businessObject.findUnique({ where: { id: parseInt(String(req.body.objectId)) }, select: { businessId: true } });
        if (!o || o.businessId !== businessId) { res.status(400).json({ success: false, message: 'Obyekt bu biznesə aid deyil' }); return; }
        data.objectId = parseInt(String(req.body.objectId));
      }
    }
    if (Object.keys(data).length === 0) { res.status(400).json({ success: false, message: 'Dəyişiklik yoxdur' }); return; }

    const updated = await prisma.businessMember.update({
      where: { id: memberId }, data,
      include: { user: { select: { id: true, name: true, publicId: true } }, object: { select: { id: true, name: true } } },
    });
    // İşçinin profili səhifə yenilənmədən "rəsmi işçi" statusunu göstərsin.
    pushLive(m.userId, action === 'accept'
      ? { kind: 'business', toast: `«${m.business.name}» sizi rəsmi işçi kimi təsdiqlədi ✅`, tone: 'success' }
      : { kind: 'business' });
    res.json({ success: true, member: updated });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// İcazələrin və rol şablonlarının siyahısı — biznes səhifəsindəki redaktor üçün.
router.get('/staff-permissions', (_req, res: Response) => {
  res.json({
    success: true,
    permissions: STAFF_PERMS.map((k) => ({ key: k, label: STAFF_PERM_LABEL[k] })),
    roles: Object.entries(STAFF_ROLES).map(([key, r]) => ({ key, label: r.label, permissions: r.perms })),
  });
});

// İstifadəçi: mənim işçiliklərim (bütün statuslar).
router.get('/me/employment', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const memberships = await prisma.businessMember.findMany({
      // Silinmiş biznes işçinin "İş yerim" bölməsində görünmür.
      where: { userId: req.adminId!, business: { deletedAt: null } },
      include: {
        // objects — "bütün biznes" üzvlüyündə alış üçün obyekt seçiminə lazımdır.
        business: { select: { id: true, name: true, voen: true, objects: { select: { id: true, name: true }, where: { isActive: true } } } },
        object: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, memberships });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// İstifadəçi: dəvətə cavab ver (accept/reject) və ya işdən ayrıl (leave).
router.put('/me/employment/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const m = await prisma.businessMember.findUnique({ where: { id }, include: { business: { select: { userId: true, name: true } } } });
    if (!m || m.userId !== req.adminId) { res.status(404).json({ success: false, message: 'Tapılmadı' }); return; }
    const action = String(req.body.action || '');

    if (action === 'accept') {
      if (m.status !== 'PENDING_USER') { res.status(400).json({ success: false, message: 'Bu dəvət təsdiq gözləmir' }); return; }
      const updated = await prisma.businessMember.update({ where: { id }, data: { status: 'ACTIVE' } });
      const me = await prisma.user.findUnique({ where: { id: req.adminId! }, select: { name: true } });
      await prisma.notification.create({
        data: { userId: m.business.userId, type: 'SYSTEM', title: 'İşçi dəvəti qəbul edildi', body: `${me?.name || 'İstifadəçi'} «${m.business.name}» işçi dəvətini qəbul etdi.`, link: '/business' },
      }).catch(() => {});
      pushLive(m.business.userId, { kind: 'business', toast: `${me?.name || 'İstifadəçi'} işçi dəvətini qəbul etdi ✅`, tone: 'success' });
      res.json({ success: true, member: updated }); return;
    }
    if (action === 'reject' || action === 'leave') {
      await prisma.businessMember.delete({ where: { id } });
      if (action === 'leave' && m.status === 'ACTIVE') {
        const me = await prisma.user.findUnique({ where: { id: req.adminId! }, select: { name: true } });
        await prisma.notification.create({
          data: { userId: m.business.userId, type: 'SYSTEM', title: 'İşçi ayrıldı', body: `${me?.name || 'İstifadəçi'} «${m.business.name}» biznesindən ayrıldı.`, link: '/business' },
        }).catch(() => {});
      }
      pushLive(m.business.userId, { kind: 'business' });
      res.json({ success: true, removed: true }); return;
    }
    res.status(400).json({ success: false, message: 'Yanlış əməliyyat' });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

router.delete('/me/members/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const m = await prisma.businessMember.findUnique({ where: { id }, include: { business: { select: { userId: true, name: true } } } });
    if (!m || m.business.userId !== req.adminId) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    await prisma.businessMember.delete({ where: { id } });
    if (m.status === 'ACTIVE') {
      await prisma.notification.create({
        data: { userId: m.userId, type: 'SYSTEM', title: 'İşçilik dayandırıldı', body: `«${m.business.name}» sizi işçi siyahısından çıxardı.`, link: '/profile' },
      }).catch(() => {});
    }
    pushLive(m.userId, { kind: 'business' });
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Mənə həvalə olunmuş biznes/obyektlər (idarəçi olduğum)
router.get('/me/managed', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const memberships = await prisma.businessMember.findMany({
      where: { userId: req.adminId, status: 'ACTIVE', business: { deletedAt: null } },
      include: {
        business: { select: { id: true, name: true, isActive: true, status: true } },
        object: { select: { id: true, name: true } },
      },
    });
    // Satış pəncərəsi üçün: yalnız SİFARİŞ icazəsi olan üzvlüklər.
    res.json({ success: true, memberships: memberships.filter((m) => effectivePerms(m).includes('orders')).map((m) => ({ ...m, permissions: effectivePerms(m) })) });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ==================== SATIŞ PƏNCƏRƏSİ (sifarişlər) ====================
// Biznesin (və ya konkret obyektin) sifarişləri. Sahibi və ya səlahiyyətli üzv görə bilər.
router.get('/me/businesses/:id/orders', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    const objectId = req.query.objectId ? parseInt(String(req.query.objectId)) : null;
    const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { userId: true } });
    if (!biz) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }

    // İcazə: sahibi, ya da bu biznes/obyekt üçün üzv.
    const allowed = biz.userId === req.adminId
      || (objectId ? await hasObjectPerm(req.adminId!, objectId, 'orders') : await hasBusinessPerm(req.adminId!, businessId, 'orders'));
    if (!allowed) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }

    // Sifarişlər = içində bu biznesə/obyektə aid elan olan order-lər.
    const orders = await prisma.order.findMany({
      where: {
        // Ödənilməmiş KART sifarişi görünmür (uğursuz ödənişdə sifariş yaranmamış sayılır).
        OR: [{ paymentMethod: { not: 'CARD' } }, { paymentStatus: 'PAID' }],
        items: {
          some: {
            listing: objectId ? { businessObjectId: objectId } : { businessId },
          },
        },
      },
      include: {
        items: { include: { listing: { select: { id: true, title: true, businessObjectId: true } } } },
        buyer: { select: { id: true, name: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    res.json({ success: true, orders });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── İŞ BÖLGÜSÜ: sifarişi işçiyə təyin et ──
// Sahib istənilən «sifarişlər» icazəli işçiyə təyin edir; işçi özü «üzərimə
// götürürəm» deyə bilər (və ya buraxa bilər). userId = null → təyinat silinir.
router.put('/orders/:id/assign', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const order = await prisma.order.findUnique({ where: { id }, select: { id: true, sellerId: true, status: true, assignedStaffId: true } });
    if (!order) { res.status(404).json({ success: false, message: 'Sifariş tapılmadı' }); return; }
    if (!(await canManageOrderAsSeller(id, order.sellerId, req.adminId!, 'orders'))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const at = await objectOfOrder(id);
    if (!at.businessId) { res.status(400).json({ success: false, message: 'Bu sifariş mağazaya aid deyil' }); return; }
    const biz = await prisma.business.findUnique({ where: { id: at.businessId }, select: { userId: true } });
    const isOwner = biz?.userId === req.adminId;
    const raw = req.body?.userId;
    const target = raw === null || raw === '' || raw === undefined ? null : parseInt(String(raw));
    if (target !== null) {
      // İşçi yalnız ÖZÜNÜ təyin edə bilər; başqasını yalnız sahib.
      if (!isOwner && target !== req.adminId) { res.status(403).json({ success: false, message: 'Başqa işçiyə yalnız biznes sahibi təyin edə bilər' }); return; }
      const ok = target === biz?.userId || (await staffWithPerm(at.businessId, at.objectId, 'orders')).includes(target);
      if (!ok) { res.status(400).json({ success: false, message: 'Bu şəxsin həmin mağazada sifariş icazəsi yoxdur' }); return; }
    } else if (!isOwner && order.assignedStaffId && order.assignedStaffId !== req.adminId) {
      res.status(403).json({ success: false, message: 'Başqasının təyinatını yalnız biznes sahibi silə bilər' }); return;
    }
    const name = target ? (await prisma.user.findUnique({ where: { id: target }, select: { name: true } }))?.name || `#${target}` : null;
    const updated = await prisma.order.update({ where: { id }, data: { assignedStaffId: target, assignedStaffName: name }, select: { id: true, assignedStaffId: true, assignedStaffName: true } });
    if (target && target !== req.adminId) {
      await prisma.notification.create({ data: { userId: target, type: 'ORDER', title: `Sifariş #${id} sizə təyin olundu`, body: 'Bu sifarişlə siz məşğul olursunuz.', link: '/business/sales' } }).catch(() => {});
      pushLive(target, { kind: 'order', id, toast: `Sifariş #${id} sizə təyin olundu`, tone: 'info' });
    }
    logStaffActivity(at, req.adminId!, { action: target ? 'order.assigned' : 'order.unassigned', targetType: 'order', targetId: id, summary: target ? `Sifariş #${id}: ${target === req.adminId ? 'üzərinə götürdü' : `${name}-ə təyin etdi`}` : `Sifariş #${id}: təyinatı sildi` });
    pushLive(order.sellerId, { kind: 'order', id });
    res.json({ success: true, order: updated });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Sifarişi təyin etmək üçün: bu mağazada «sifarişlər» icazəli şəxslər.
router.get('/me/businesses/:id/order-staff', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(String(req.params.id));
    const objectId = req.query.objectId ? parseInt(String(req.query.objectId)) : null;
    const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { userId: true } });
    if (!biz) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }
    const allowed = biz.userId === req.adminId || (objectId ? await hasObjectPerm(req.adminId!, objectId, 'orders') : await hasBusinessPerm(req.adminId!, businessId, 'orders'));
    if (!allowed) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const ids = [biz.userId, ...(await staffWithPerm(businessId, objectId, 'orders'))];
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    res.json({ success: true, isOwner: biz.userId === req.adminId, me: req.adminId, staff: ids.map((id) => ({ id, name: users.find((u) => u.id === id)?.name || `#${id}`, owner: id === biz.userId })) });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// ── ƏMƏLİYYAT JURNALI + İŞÇİ HESABATI (yalnız biznes sahibi) ──
router.get('/me/businesses/:id/activity', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(String(req.params.id));
    if (!(await ownsBiz(businessId, req.adminId!))) { res.status(403).json({ success: false, message: 'İcazə yoxdur' }); return; }
    const days = Math.max(1, Math.min(90, parseInt(String(req.query.days || '30')) || 30));
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const userId = req.query.userId ? parseInt(String(req.query.userId)) : null;
    const [recent, grouped] = await Promise.all([
      prisma.staffActivity.findMany({ where: { businessId, ...(userId ? { userId } : {}) }, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.staffActivity.groupBy({ by: ['userId', 'userName', 'targetType'], where: { businessId, createdAt: { gte: since } }, _count: { _all: true } }),
    ]);
    // İşçi üzrə hesabat: son N gündə neçə sifariş / məhsul / rəy / iadə / şikayət əməliyyatı.
    const report = new Map<number, { userId: number; name: string; total: number; byType: Record<string, number> }>();
    for (const g of grouped) {
      const r = report.get(g.userId) || { userId: g.userId, name: g.userName, total: 0, byType: {} };
      r.total += g._count._all;
      r.byType[g.targetType || 'other'] = (r.byType[g.targetType || 'other'] || 0) + g._count._all;
      report.set(g.userId, r);
    }
    res.json({ success: true, days, activity: recent, report: Array.from(report.values()).sort((a, b) => b.total - a.total) });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Biznes sifarişinin statusu: routes/cart.ts → PUT /orders/:id/status (eyni kod
// satıcı, biznes sahibi və səlahiyyətli işçi üçün). Buradakı ayrıca surət silindi.

// ==================== ADMIN: BİZNES TƏSDİQİ ====================

router.get('/admin/businesses', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const { status } = req.query;
    // Silinmiş bizneslər siyahıda görünmür (sətir yalnız maliyyə tarixçəsi
    // üçün bazada qalır). ?includeDeleted=1 ilə göstərmək olar.
    const where: any = String(req.query.includeDeleted || '') === '1' ? {} : { deletedAt: null };
    if (status && status !== 'all') where.status = status;
    // Axtarış — şirkət adı, VÖEN, sahib/təsisçi və müraciəti göndərən şəxs.
    const q = String(req.query.search || '').trim();
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { voen: { contains: q } },
        { ownerName: { contains: q, mode: 'insensitive' } },
        { founderName: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q } },
        { user: { name: { contains: q, mode: 'insensitive' } } },
        { user: { phone: { contains: q } } },
      ];
    }
    const businesses = await prisma.business.findMany({
      where,
      include: {
        user: { select: {
          id: true, name: true, phone: true, publicId: true,
          // Yaradanın təsdiqlənmiş kimlik məlumatları — admin sənəddəki sahiblə
          // müqayisə etsin (ad uyğundurmu, doğru/yanlışdırmı və s.).
          idNumber: true, birthDate: true, gender: true, idVerifyStatus: true,
          idCardImage: true, selfieImage: true, idAiNameMatch: true, idAiFaceMatch: true,
        } },
        // Silinmiş obyektlər göstərilmir — əvvəl «sil»dən sonra da kartda qalırdı.
        objects: { where: { deletedAt: null } },
        banks: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, businesses });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.put('/admin/businesses/:id/approve', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    // ── SAHİBİN KİMLİYİ TƏSDİQLİDİRMİ ──
    // Biznes yaradarkən bu şərt yoxlanılır, amma köhnə (qayda sərtləşməmişdən
    // əvvəlki) müraciətlərdə sahibi təsdiqsiz ola bilər; həmçinin istifadəçi
    // sonradan kimliyini silmiş ola bilər. Təsdiqsiz profilə biznes açmaq
    // bütün kimlik yoxlamasını mənasız edir — ona görə admin bunu bilərək
    // (?force=1) təsdiqləməlidir.
    const target = await prisma.business.findUnique({
      where: { id },
      select: { userId: true, deletedAt: true, user: { select: { idVerifyStatus: true, name: true } } },
    });
    if (!target) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }
    if (target.deletedAt) { res.status(400).json({ success: false, message: 'Silinmiş biznes təsdiqlənə bilməz' }); return; }
    if (target.user.idVerifyStatus !== 'APPROVED' && String(req.query.force || '') !== '1') {
      res.status(409).json({
        success: false,
        code: 'OWNER_ID_NOT_VERIFIED',
        ownerStatus: target.user.idVerifyStatus || null,
        message: `Bu biznesin sahibinin (${target.user.name || 'ad yoxdur'}) kimliyi təsdiqlənməyib${target.user.idVerifyStatus ? ` (status: ${target.user.idVerifyStatus})` : ''}. Profil Veriff ilə doğrulanmayınca təsdiq etmək tövsiyə olunmur — davam etmək üçün təsdiqləyin.`,
      });
      return;
    }
    if (target.user.idVerifyStatus !== 'APPROVED') {
      console.warn(`[admin] biznes ${id} SAHİBİ TƏSDİQSİZ olduğu halda təsdiqləndi (admin ${req.adminName || req.adminId})`);
    }
    const biz = await prisma.business.update({
      where: { id },
      // Təsdiq həm də AKTİVLƏŞDİRİR. Əvvəl yalnız `status` dəyişirdi; `isActive`
      // ayrı sahədir və toxunulmurdu — nəticədə admin "təsdiqlədim" deyirdi,
      // sayt isə elanları "biznes deaktivdir" deyə gizlədirdi.
      data: { status: 'APPROVED', isActive: true, reviewedAt: new Date(), rejectionReason: null },
    });
    await prisma.user.update({ where: { id: biz.userId }, data: { sellerVerified: true, sellerVerifiedAt: new Date() } });
    await prisma.notification.create({
      data: { userId: biz.userId, type: 'SYSTEM', title: 'Biznes təsdiqləndi', body: `"${biz.name}" təsdiqləndi — artıq kartla satış mümkündür.`, link: '/business' },
    }).catch(() => {});
    pushLive(biz.userId, { kind: 'business', id: biz.id, status: 'APPROVED', toast: `Biznes təsdiqləndi ✓ «${biz.name}»`, tone: 'success' });
    // Biznes aktivləşdi — onun elanları vitrinə qayıda bilər.
    pushPublicListings({ reason: 'approved' });
    res.json({ success: true, business: biz });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.put('/admin/businesses/:id/reject', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { reason } = req.body;
    if (!reason?.trim()) { res.status(400).json({ success: false, message: 'Səbəb tələb olunur' }); return; }
    const before = await prisma.business.findUnique({ where: { id }, select: { status: true } });
    if (!before) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }
    const wasApproved = before.status === 'APPROVED';
    const biz = await prisma.business.update({
      // Təsdiqli biznes rədd edilirsə saytdan da götürülür — əvvəl elanları açıq qalırdı.
      where: { id }, data: { status: 'REJECTED', reviewedAt: new Date(), rejectionReason: reason.trim(), ...(wasApproved ? { isActive: false } : {}) },
    });
    const stillApproved = await prisma.business.count({ where: { userId: biz.userId, status: 'APPROVED', deletedAt: null } });
    if (stillApproved === 0) await prisma.user.update({ where: { id: biz.userId }, data: { sellerVerified: false } });
    // Rədd → ödənilmiş haqq yenidən istifadəyə açılır. Pul alındı, amma biznes
    // açılmadı: istifadəçi düzəldib yenidən göndərəndə təkrar ödəməməlidir.
    // (Artıq açılıb işləmiş biznesdə haqq xərclənib — geri açılmır.)
    if (!wasApproved) await releaseFee(id);
    else pushPublicListings({ reason: 'removed' });
    await prisma.notification.create({
      data: { userId: biz.userId, type: 'SYSTEM', title: 'Biznes rədd edildi', body: `"${biz.name}": ${reason.trim()}${wasApproved ? '\n\nBiznes və elanları saytdan götürüldü.' : '\n\nÖdədiyiniz haqq qüvvədədir — düzəlişdən sonra əlavə ödəniş etmədən yenidən müraciət edə bilərsiniz.'}`, link: '/business' },
    }).catch(() => {});
    pushLive(biz.userId, { kind: 'business', id: biz.id, status: 'REJECTED', toast: `Biznes rədd edildi: «${biz.name}»`, tone: 'error' });
    res.json({ success: true, business: biz });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── ADMIN: biznesi AI ilə YENİDƏN yoxla (saxlanmış sənədlər üzərində) ──
// AI bəzən işləmir/yanlış işləyir — admin istədiyi vaxt yenidən çağıra bilər.
router.post('/admin/businesses/:id/ai-recheck', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id }, include: { user: { select: { name: true } } } });
    if (!biz) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }
    const docs: BusinessDoc[] = [];
    if (biz.proofType === 'TAX_DOC') {
      const p = storedPath(biz.taxDocImage); if (p) docs.push({ label: 'Vergi qeydiyyatı sənədi', path: p });
    } else {
      const c = storedPath(biz.companyDocImage); if (c) docs.push({ label: 'Şirkət sənədi', path: c });
      const a = storedPath(biz.powerOfAttorneyImage); if (a) docs.push({ label: 'Etibarnamə', path: a });
    }
    if (!docs.length) { res.status(400).json({ success: false, message: 'Yoxlanacaq sənəd tapılmadı (fayllar diskdə yoxdur)' }); return; }
    const ai = await verifyBusinessAI(
      docs, biz.proofType as 'TAX_DOC' | 'POWER_OF_ATTORNEY',
      { name: biz.name, voen: biz.voen, ownerName: biz.ownerName, founderName: biz.founderName },
      (biz.user?.name || '').trim(),
    );
    const aiRec = ai.ok && ai.authorized && ai.documentValid && ai.voenMatch && ai.confidence >= 0.75 && ai.fraudSignals.length === 0;
    const updated = await prisma.business.update({
      where: { id },
      data: {
        aiAuthorized: ai.ok ? ai.authorized : null,
        aiVoenMatch: ai.ok ? ai.voenMatch : null,
        aiConfidence: ai.ok ? ai.confidence : null,
        aiFraudSignals: ai.fraudSignals,
        aiReason: ai.error ? ai.error : ai.reason,
        autoApproved: aiRec,
      },
    });
    res.json({ success: true, ai, aiRecommendsApprove: aiRec, business: updated });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});


// ── VOEN / IBAN DUBLİKAT YOXLAMASI ────────────────────────────────────────
// Eyni VÖEN başqa bir biznesdə qeydiyyatdadırsa bu, saxtakarlıq əlamətidir:
// bir şirkət ikinci dəfə hesab açır, ya da kimsə başqasının sənədini işlədir.
// Admin yüzlərlə VÖEN-i əl ilə tutuşdurmasın deyə sistem özü tapır.
//
// Müqayisə YALNIZ rəqəmlər üzrədir — "1234567891" və "12345678-91" eynidir.
//
// SİLİNMİŞ bizneslər sayılmır. Silmə "yumşaqdır" — sətir maliyyə tarixçəsi üçün
// bazada qalır, amma saytda və admin siyahısında görünmür. Əvvəl bu süzgəc
// yox idi: bütün bizneslər silinsə belə köhnə sətirlər tapılır və admin
// «Bu VÖEN artıq N biznesdə var» xəbərdarlığını görürdü — halbuki heç bir
// canlı biznes yox idi. VÖEN silinmiş bizneslə birlikdə yenidən istifadəyə açılır.
async function findVoenDuplicates(voen: string, exceptId: number) {
  const digits = String(voen || '').replace(/\D/g, '');
  if (digits.length < 6) return [];          // çox qısa → mənasız uyğunluq verir
  const all = await prisma.business.findMany({
    where: { id: { not: exceptId }, deletedAt: null },
    select: { id: true, name: true, voen: true, status: true, isActive: true, createdAt: true, userId: true },
    take: 2000,
  });
  return all
    .filter((b) => String(b.voen || '').replace(/\D/g, '') === digits)
    .map((b) => ({
      id: b.id, name: b.name, voen: b.voen, status: b.status,
      isActive: b.isActive, createdAt: b.createdAt, ownerUserId: b.userId,
    }));
}

// Eyni IBAN iki biznesdə → pul eyni hesaba gedir. Bu da yoxlanılır.
// VÖEN yoxlaması kimi burada da SİLİNMİŞ bizneslər nəzərə alınmır.
async function findIbanDuplicates(ibans: string[], exceptId: number) {
  const norm = ibans.map((i) => String(i || '').toUpperCase().replace(/[\s-]/g, '')).filter(Boolean);
  if (!norm.length) return [];
  const rows = await prisma.bankAccount.findMany({
    where: { businessId: { not: exceptId }, business: { deletedAt: null } },
    select: { iban: true, businessId: true, business: { select: { id: true, name: true, voen: true, status: true } } },
    take: 3000,
  });
  const out: any[] = [];
  for (const r of rows) {
    const ri = String(r.iban || '').toUpperCase().replace(/[\s-]/g, '');
    if (norm.includes(ri) && r.business) {
      out.push({ iban: r.iban, id: r.business.id, name: r.business.name, voen: r.business.voen, status: r.business.status });
    }
  }
  return out;
}

// Admin VÖEN-i əl ilə yazanda da canlı yoxlasın deyə ayrıca endpoint.
router.get('/admin/businesses/:id/voen-check', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const voen = String(req.query.voen || '');
    const duplicates = await findVoenDuplicates(voen, id);
    res.json({ success: true, duplicates });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// ── ADMIN: sənəddən şirkət məlumatlarını AI ilə OXU (search) — saxlamır, qaytarır ──
// Admin nəticəni görüb istəsə redaktə formasına tətbiq edir.
router.post('/admin/businesses/:id/ai-extract', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const biz = await prisma.business.findUnique({ where: { id } });
    if (!biz) { res.status(404).json({ success: false, message: 'Biznes tapılmadı' }); return; }
    const docPath = storedPath(biz.proofType === 'TAX_DOC' ? biz.taxDocImage : biz.companyDocImage) || storedPath(biz.taxDocImage) || storedPath(biz.companyDocImage);
    if (!docPath) { res.status(400).json({ success: false, message: 'Oxunacaq sənəd tapılmadı' }); return; }
    const info = await extractBusinessInfo(docPath);
    // Bank sənəd(lər)indən IBAN-ları da oxu — admin eyni anda IBAN-ı doldursun.
    const bankDocs = (biz.bankDocImages?.length ? biz.bankDocImages : (biz.bankDocImage ? [biz.bankDocImage] : []));
    const ibans: string[] = [];
    for (const bd of bankDocs) {
      const p = storedPath(bd);
      if (!p) continue;
      try { const r = await extractBankAccounts(p); for (const a of r.accounts || []) if (a.iban) ibans.push(a.iban); } catch { /* keç */ }
    }
    const uniqIbans = [...new Set(ibans)];
    // AI-ın oxuduğu VÖEN/IBAN başqa biznesdə varmı? Admin təsdiqdən əvvəl görsün.
    const [voenDuplicates, ibanDuplicates] = await Promise.all([
      info?.voen ? findVoenDuplicates(info.voen, id) : Promise.resolve([]),
      findIbanDuplicates(uniqIbans, id),
    ]);
    res.json({ success: true, info, ibans: uniqIbans, voenDuplicates, ibanDuplicates });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── ADMIN: biznes məlumatlarını əl ilə redaktə et ──
router.put('/admin/businesses/:id', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const b = req.body || {};
    const data: any = {};
    const s = (v: any): string | undefined => (typeof v === 'string' ? v.trim() : undefined);
    const name = s(b.name), voen = s(b.voen), ownerName = s(b.ownerName), founderName = s(b.founderName), phone = s(b.phone);
    // name/voen/ownerName/founderName MƏCBURİDİR (schema non-null) — yalnız boş
    // olmayanda yenilə. founderName boşdursa sahibə bərabər götürülür.
    if (name) data.name = name;
    if (voen) data.voen = voen;
    if (ownerName) data.ownerName = ownerName;
    const founder = founderName || ownerName; // boşdursa sahib
    if (founder) data.founderName = founder;
    if (phone !== undefined) data.phone = phone || null; // phone nullable-dır
    if (b.proofType === 'TAX_DOC' || b.proofType === 'POWER_OF_ATTORNEY') data.proofType = b.proofType;
    // Şəxs növü: açıq göndərilibsə onu, yoxsa VÖEN-in son rəqəmindən təyin et (1=hüquqi, 2=fiziki).
    if (b.kind === 'LEGAL' || b.kind === 'PHYSICAL') data.kind = b.kind;
    else if (voen) data.kind = voen.replace(/\D/g, '').slice(-1) === '1' ? 'LEGAL' : 'PHYSICAL';
    const biz = await prisma.business.update({ where: { id }, data });
    pushLive(biz.userId, { kind: 'business', id: biz.id });
    res.json({ success: true, business: biz });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── ADMIN: biznesə bank hesabı (IBAN) əlavə et — sənədə baxıb ──
router.post('/admin/businesses/:id/banks', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const businessId = parseInt(req.params.id);
    const iban = String(req.body?.iban || '').replace(/\s+/g, '').toUpperCase();
    const title = typeof req.body?.title === 'string' ? (req.body.title.trim() || null) : null;
    if (!iban) { res.status(400).json({ success: false, message: 'IBAN tələb olunur' }); return; }
    const chk = validateIban(iban);
    if (!chk.ok) { res.status(400).json({ success: false, message: chk.error }); return; }
    const count = await prisma.bankAccount.count({ where: { businessId } });
    const bank = await prisma.bankAccount.create({ data: { businessId, iban: chk.iban, title, isPrimary: count === 0, isActive: true } });
    res.json({ success: true, bank });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── ADMIN: bank hesabını redaktə et (IBAN/ad) ──
router.put('/admin/banks/:id', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const iban = String(req.body?.iban || '').replace(/\s+/g, '').toUpperCase();
    const title = typeof req.body?.title === 'string' ? (req.body.title.trim() || null) : undefined;
    if (!iban) { res.status(400).json({ success: false, message: 'IBAN tələb olunur' }); return; }
    const chk = validateIban(iban);
    if (!chk.ok) { res.status(400).json({ success: false, message: chk.error }); return; }
    const bank = await prisma.bankAccount.update({ where: { id }, data: { iban: chk.iban, ...(title !== undefined ? { title } : {}) } });
    res.json({ success: true, bank });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── ADMIN: bank hesabını sil ──
router.delete('/admin/banks/:id', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    await prisma.bankAccount.delete({ where: { id } });
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// ── ADMIN: BÜTÜN OBYEKTLƏR ───────────────────────────────────────────────
// Obyektlər biznesin içində gizli qalırdı — hansı obyektin hansı biznesə aid
// olduğunu görmək üçün hər biznesi açmaq lazım idi. Bu siyahı obyekt üzrə
// baxış verir: sahib biznes, əlaqə, məkan, elan sayları, satış sayı.
router.get('/admin/objects', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.search || '').trim();
    const where: any = { deletedAt: null };
    if (String(req.query.includeDeleted || '') === '1') delete where.deletedAt;
    if (req.query.businessId) { const bid = parseInt(String(req.query.businessId)); if (bid) where.businessId = bid; }
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { address: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q } },
        { business: { name: { contains: q, mode: 'insensitive' } } },
        { business: { voen: { contains: q } } },
      ];
    }

    const objects = await prisma.businessObject.findMany({
      where,
      include: {
        business: { select: { id: true, name: true, voen: true, status: true, isActive: true, deletedAt: true, user: { select: { id: true, name: true, phone: true } } } },
        _count: { select: { listings: true, managers: true, comments: true, purchases: true } },
      },
      orderBy: [{ businessId: 'asc' }, { createdAt: 'desc' }],
      take: 500,
    });

    // Elanların statusa görə bölgüsü — bir sorğu ilə hamısı üçün.
    const ids = objects.map((o) => o.id);
    const grouped = ids.length
      ? await prisma.listing.groupBy({ by: ['businessObjectId', 'status'], where: { businessObjectId: { in: ids } }, _count: { _all: true } })
      : [];
    const byObject = new Map<number, Record<string, number>>();
    for (const g of grouped) {
      const k = g.businessObjectId!;
      const row = byObject.get(k) || {};
      row[g.status] = g._count._all;
      byObject.set(k, row);
    }

    res.json({
      success: true,
      objects: objects.map((o) => ({ ...o, listingStats: byObject.get(o.id) || {} })),
      total: objects.length,
    });
  } catch (error: any) { res.status(400).json({ success: false, message: error.message }); }
});

// Bir obyektin elanları — sətir açılanda çəkilir (siyahını ağırlaşdırmasın).
router.get('/admin/objects/:id/listings', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const listings = await prisma.listing.findMany({
      where: { businessObjectId: id },
      select: {
        id: true, title: true, price: true, images: true, category: true, type: true,
        status: true, stock: true, createdAt: true, archivedAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    res.json({ success: true, listings });
  } catch (error: any) { res.status(400).json({ success: false, message: error.message }); }
});

// ── ADMIN: aktiv/deaktiv ─────────────────────────────────────────────────
// Silmə DEYİL: elanlar bazada qalır, sadəcə saytda görünmür. Yenidən aktiv
// ediləndə hər şey olduğu kimi qayıdır. Elanların statusuna TOXUNMURUQ —
// ictimai sorğular onsuz da biznes/obyekt aktivliyini yoxlayır.
router.patch('/admin/businesses/:id/active', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const isActive = req.body?.isActive === true;
    const biz = await prisma.business.update({ where: { id }, data: { isActive } });
    pushLive(biz.userId, {
      kind: 'business', id: biz.id,
      toast: isActive ? `Biznes aktivləşdirildi: «${biz.name}»` : `Biznes deaktiv edildi: «${biz.name}»`,
      tone: isActive ? 'success' : 'error',
    });
    pushPublicListings({ reason: isActive ? 'approved' : 'removed' });
    res.json({ success: true, business: { id: biz.id, isActive: biz.isActive } });
  } catch (error: any) { res.status(400).json({ success: false, message: error.message }); }
});

router.patch('/admin/objects/:id/active', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const isActive = req.body?.isActive === true;
    const obj = await prisma.businessObject.update({ where: { id }, data: { isActive }, include: { business: { select: { userId: true } } } });
    pushLive(obj.business?.userId, { kind: 'object', id: obj.id, toast: isActive ? `Obyekt aktivləşdirildi: «${obj.name}»` : `Obyekt deaktiv edildi: «${obj.name}»`, tone: isActive ? 'success' : 'error' });
    pushPublicListings({ reason: isActive ? 'approved' : 'removed' });
    res.json({ success: true, object: { id: obj.id, isActive: obj.isActive } });
  } catch (error: any) { res.status(400).json({ success: false, message: error.message }); }
});

// Biznesi sil — ona aid BÜTÜN obyektlər və elanlar da gedir.
//
// NİYƏ HƏQİQİ SİLMƏ YOX, ARXİVLƏŞDİRMƏ:
// OrderItem.listingId FK-sı Cascade-dir. Elanı bazadan həqiqətən silsək,
// həmin məhsulun SİFARİŞ SƏTİRLƏRİ də silinir — yəni "kim nə aldı, biz kimə
// nə qədər borcluyuq" tarixçəsi itir. Eyni səbəbdən biznes sətri də qalır:
// SellerLedger.businessId SetNull-dur, biznes silinsə hesablaşma hansı biznesə
// aid olduğunu itirərdi.
//
// Ona görə: sətirlər bazada qalır, amma saytın heç bir yerində görünmür —
// elanlar ARCHIVED statusuna keçir (bütün ictimai sorğular APPROVED tələb edir),
// biznes/obyekt isə `deletedAt` alır və deaktiv edilir.
router.delete('/admin/businesses/:id', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (Number.isNaN(id)) { res.status(400).json({ success: false, message: 'Yanlış ID' }); return; }
    const objects = await prisma.businessObject.findMany({ where: { businessId: id }, select: { id: true } });
    const objectIds = objects.map((o) => o.id);
    const now = new Date();
    const archived = await prisma.$transaction(async (tx) => {
      const del = await tx.listing.updateMany({
        where: {
          OR: [{ businessId: id }, ...(objectIds.length ? [{ businessObjectId: { in: objectIds } }] : [])],
          status: { not: 'ARCHIVED' },
        },
        data: { status: 'ARCHIVED', archivedAt: now },
      });
      await tx.businessObject.updateMany({ where: { businessId: id }, data: { deletedAt: now, isActive: false } });
      const b = await tx.business.update({ where: { id }, data: { deletedAt: now, isActive: false } });
      return { count: del.count, userId: b.userId };
    });
    // Təsdiqli biznesi qalmayan sahib «təsdiqli satıcı» sayılmır (sahibin öz silməsində də belədir).
    const stillApproved = await prisma.business.count({ where: { userId: archived.userId, status: 'APPROVED', deletedAt: null } });
    if (stillApproved === 0) await prisma.user.update({ where: { id: archived.userId }, data: { sellerVerified: false } }).catch(() => {});
    await prisma.notification.create({
      data: { userId: archived.userId, type: 'SYSTEM', title: 'Biznesiniz silindi', body: 'Admin biznesinizi və ona aid elanları saytdan götürdü. Sualınız varsa dəstəyə yazın.', link: '/support' },
    }).catch(() => {});
    pushLive(archived.userId, { kind: 'business', id });
    pushPublicListings({ reason: 'removed' });
    res.json({ success: true, deletedListings: archived.count, deletedObjects: objectIds.length });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Obyekti sil — ona aid BÜTÜN elanlar da gedir.
// Yuxarıdakı izahla eyni səbəbdən sətirlər bazada qalır (satış tarixçəsi
// itməsin), amma saytda görünmür.
router.delete('/admin/objects/:id', requirePermission('businesses'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (Number.isNaN(id)) { res.status(400).json({ success: false, message: 'Yanlış ID' }); return; }
    const now = new Date();
    const archived = await prisma.$transaction(async (tx) => {
      const del = await tx.listing.updateMany({
        where: { businessObjectId: id, status: { not: 'ARCHIVED' } },
        data: { status: 'ARCHIVED', archivedAt: now },
      });
      const o = await tx.businessObject.update({ where: { id }, data: { deletedAt: now, isActive: false }, include: { business: { select: { userId: true } } } });
      return { count: del.count, userId: o.business?.userId };
    });
    pushLive(archived.userId, { kind: 'object', id });
    pushPublicListings({ reason: 'removed' });
    res.json({ success: true, deletedListings: archived.count });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

export default router;
