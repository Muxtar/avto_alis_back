import { Router, Response } from 'express';
import { PrismaClient, Prisma } from '@prisma/client';
import { adminAuth, AuthRequest } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimiter';

const router = Router();
const prisma = new PrismaClient();

// Kontakt əməliyyatları — spam qoruması: 60 istek / saat (bulk sinxron nəzərə alınıb).
const contactLimiter = rateLimit(60, 60 * 60 * 1000);

// Yalnız rəqəmlər (uyğunlaşdırma açarı). Ən azı 7 rəqəm tələb olunur.
function digits(s: any): string {
  return String(s || '').replace(/\D/g, '');
}
// Uyğunlaşdırma son 9 rəqəm üzərindən gedir (AZ nömrələri +994 ilə/siz, boşluqlu/suz
// fərqli formatlarda saxlanıla bilər — son 9 rəqəm hamısında eynidir).
function last9(s: string): string {
  return s.slice(-9);
}

// Kontaktlara qeydiyyatlı istifadəçiləri bağla (bir sorğu ilə, son 9 rəqəm üzrə).
// `hidden` kontaktda (çatdan əlavə olunub) nömrə cavaba düşmür — yalnız ad və istifadəçi.
async function attachMatches(contacts: { id: number; name: string; phone: string; phoneDigits: string; hidden: boolean; createdAt: Date }[]) {
  if (contacts.length === 0) return [];
  const keys = Array.from(new Set(contacts.map((c) => last9(c.phoneDigits)).filter((k) => k.length >= 7)));
  let matched: { id: number; name: string; avatar: string | null; d9: string }[] = [];
  if (keys.length > 0) {
    // Köhnə istifadəçilərdə telefon boşluqlu saxlanıla bilər — SQL-də rəqəmlərə salıb müqayisə edirik.
    matched = await prisma.$queryRaw<{ id: number; name: string; avatar: string | null; d9: string }[]>(
      Prisma.sql`SELECT id, name, avatar, right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) AS d9
                 FROM "User"
                 WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = ANY(${keys})
                   AND type != 'COURIER'`
    );
  }
  const byKey = new Map(matched.map((u) => [u.d9, u]));
  return contacts.map((c) => {
    const u = byKey.get(last9(c.phoneDigits));
    return {
      id: c.id, name: c.name, phone: c.hidden ? '' : c.phone, hidden: c.hidden, createdAt: c.createdAt,
      // Platformada qeydiyyatlıdırsa — profil/mesaj üçün istifadəçi məlumatı.
      user: u ? { id: u.id, name: u.name, avatar: u.avatar } : null,
    };
  });
}

// Kontaktlarım — qeydiyyat uyğunluğu ilə birlikdə.
router.get('/me/contacts', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const contacts = await prisma.contact.findMany({
      where: { ownerId: req.adminId! },
      orderBy: { name: 'asc' },
    });
    res.json({ success: true, contacts: await attachMatches(contacts) });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Kontakt əlavə et.
router.post('/me/contacts', contactLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 80);
    const phone = String(req.body.phone || '').trim().slice(0, 30);
    const pd = digits(phone);
    if (!name) { res.status(400).json({ success: false, message: 'Ad tələb olunur' }); return; }
    if (pd.length < 7) { res.status(400).json({ success: false, message: 'Düzgün nömrə yazın (ən azı 7 rəqəm)' }); return; }
    const contact = await prisma.contact.create({
      data: { ownerId: req.adminId!, name, phone, phoneDigits: pd },
    });
    const [withMatch] = await attachMatches([contact]);
    res.status(201).json({ success: true, contact: withMatch });
  } catch (e: any) {
    if (e?.code === 'P2002') { res.status(400).json({ success: false, message: 'Bu nömrə artıq kontaktlarınızdadır' }); return; }
    res.status(400).json({ success: false, message: e.message });
  }
});

// Chat-dan kontakt əlavə et — söhbət etdiyin istifadəçini adı ilə saxla (WhatsApp üslubu).
// Telefonu SERVER özü tapır (istifadəçi nömrəni bilməyə/görməyə ehtiyac yoxdur).
router.post('/me/contacts/from-user', contactLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const uid = parseInt(String(req.body.userId));
    const name = String(req.body.name || '').trim().slice(0, 80);
    if (Number.isNaN(uid)) { res.status(400).json({ success: false, message: 'userId tələb olunur' }); return; }
    if (uid === req.adminId) { res.status(400).json({ success: false, message: 'Özünüzü əlavə edə bilməzsiniz' }); return; }
    const target = await prisma.user.findUnique({ where: { id: uid }, select: { id: true, name: true, phone: true } });
    if (!target) { res.status(404).json({ success: false, message: 'İstifadəçi tapılmadı' }); return; }
    // Yalnız artıq yazışdığınız şəxs əlavə oluna bilər — əks halda istifadəçi ID-lərini sıra ilə
    // yoxlayıb nömrə toplamaq olardı. Nömrə özü də cavabda göstərilmir (hidden).
    const talked = await prisma.message.findFirst({
      where: { conversationId: null, OR: [{ senderId: req.adminId!, receiverId: uid }, { senderId: uid, receiverId: req.adminId! }] },
      select: { id: true },
    });
    if (!talked) { res.status(403).json({ success: false, message: 'Yalnız yazışdığınız şəxsi kontaktlara əlavə edə bilərsiniz' }); return; }
    const pd = digits(target.phone);
    if (pd.length < 7) { res.status(400).json({ success: false, message: 'Bu istifadəçini kontakta əlavə etmək mümkün deyil' }); return; }
    const existing = await prisma.contact.findFirst({ where: { ownerId: req.adminId!, phoneDigits: pd } });
    if (existing) { const [w] = await attachMatches([existing]); res.json({ success: true, contact: w, already: true }); return; }
    const contact = await prisma.contact.create({ data: { ownerId: req.adminId!, name: name || target.name || 'Kontakt', phone: target.phone, phoneDigits: pd, hidden: true } });
    const [withMatch] = await attachMatches([contact]);
    res.status(201).json({ success: true, contact: withMatch });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Toplu əlavə — gələcəkdə telefon kontaktlarının sinxronu üçün.
// Mövcud nömrələr atlanır (idempotent), maksimum 500 kontakt / sorğu.
router.post('/me/contacts/bulk', contactLimiter, adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const raw = Array.isArray(req.body.contacts) ? req.body.contacts.slice(0, 500) : [];
    const clean = raw
      .map((c: any) => ({
        name: String(c?.name || '').trim().slice(0, 80),
        phone: String(c?.phone || '').trim().slice(0, 30),
        phoneDigits: digits(c?.phone),
      }))
      .filter((c: any) => c.name && c.phoneDigits.length >= 7);
    if (clean.length === 0) { res.status(400).json({ success: false, message: 'Əlavə ediləcək kontakt yoxdur' }); return; }
    const result = await prisma.contact.createMany({
      data: clean.map((c: any) => ({ ...c, ownerId: req.adminId! })),
      skipDuplicates: true,
    });
    res.json({ success: true, added: result.count, total: clean.length });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

// Kontaktı redaktə et (ad/nömrə).
router.put('/me/contacts/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const c = await prisma.contact.findUnique({ where: { id }, select: { ownerId: true } });
    if (!c || c.ownerId !== req.adminId) { res.status(404).json({ success: false, message: 'Kontakt tapılmadı' }); return; }
    const data: any = {};
    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim().slice(0, 80);
      if (!name) { res.status(400).json({ success: false, message: 'Ad boş ola bilməz' }); return; }
      data.name = name;
    }
    if (req.body.phone !== undefined) {
      const phone = String(req.body.phone).trim().slice(0, 30);
      const pd = digits(phone);
      if (pd.length < 7) { res.status(400).json({ success: false, message: 'Düzgün nömrə yazın' }); return; }
      data.phone = phone;
      data.phoneDigits = pd;
      data.hidden = false;   // nömrəni sahibi özü yazdı
    }
    const updated = await prisma.contact.update({ where: { id }, data });
    const [withMatch] = await attachMatches([updated]);
    res.json({ success: true, contact: withMatch });
  } catch (e: any) {
    if (e?.code === 'P2002') { res.status(400).json({ success: false, message: 'Bu nömrə artıq kontaktlarınızdadır' }); return; }
    res.status(400).json({ success: false, message: e.message });
  }
});

// Kontaktı sil.
router.delete('/me/contacts/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const c = await prisma.contact.findUnique({ where: { id }, select: { ownerId: true } });
    if (!c || c.ownerId !== req.adminId) { res.status(404).json({ success: false, message: 'Kontakt tapılmadı' }); return; }
    await prisma.contact.delete({ where: { id } });
    res.json({ success: true });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

export default router;
