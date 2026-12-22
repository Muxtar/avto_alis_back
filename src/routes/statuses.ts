import { Router, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import fs from 'fs';
import path from 'path';
import { adminAuth, AuthRequest } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimiter';
import { chatUpload, UPLOADS_DIR } from '../middleware/upload';

// STATUS — 24 saatlıq paylaşım (mətn, şəkil və ya video), çatın «Status» bölməsi.
// KİM GÖRÜR: yalnız müəlliflə 1:1 yazışması olanlar (bloklananlar istisna). Nömrə heç yerdə qaytarılmır.
const router = Router();
const prisma = new PrismaClient();

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE = 20;          // bir istifadəçinin eyni anda aktiv status sayı
const MAX_TEXT = 500;
const BGS = ['#4348f8', '#059669', '#d97706', '#db2777', '#0f172a', '#7c3aed'];
const postLimiter = rateLimit(30, 60 * 60 * 1000);

const USER = { id: true, name: true, avatar: true } as const;

/** Mənimlə 1:1 yazışması olan istifadəçilər (hər iki istiqamət), bloklar çıxılmaqla. */
async function audience(me: number): Promise<Set<number>> {
  const [rows, blocks] = await Promise.all([
    prisma.message.findMany({
      where: { conversationId: null, OR: [{ senderId: me }, { receiverId: me }] },
      select: { senderId: true, receiverId: true },
      distinct: ['senderId', 'receiverId'],
    }),
    prisma.blockedUser.findMany({ where: { OR: [{ blockerId: me }, { blockedId: me }] }, select: { blockerId: true, blockedId: true } }),
  ]);
  const ids = new Set<number>();
  for (const r of rows) {
    const other = r.senderId === me ? r.receiverId : r.senderId;
    if (other && other !== me) ids.add(other);
  }
  for (const b of blocks) ids.delete(b.blockerId === me ? b.blockedId : b.blockerId);
  return ids;
}

const removeFile = (name?: string | null) => {
  if (!name || !/^chat-[\w.-]+$/.test(name)) return;
  fs.unlink(path.join(UPLOADS_DIR, name), () => { /* fayl artıq yoxdursa problem deyil */ });
};

/** Müddəti bitmiş statusları və fayllarını sil (hər yeni paylaşımda çağırılır). */
async function purgeExpired() {
  const old = await prisma.status.findMany({ where: { expiresAt: { lt: new Date() } }, select: { id: true, mediaUrl: true }, take: 200 });
  if (!old.length) return;
  await prisma.status.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
  old.forEach((o) => removeFile(o.mediaUrl));
}

// Lent: mənim statuslarım + yazışdığım şəxslərin aktiv statusları (şəxsə görə qruplanmış).
router.get('/statuses', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const me = req.adminId!;
    const now = new Date();
    const ids = await audience(me);
    const [mine, others] = await Promise.all([
      prisma.status.findMany({ where: { userId: me, expiresAt: { gt: now } }, orderBy: { createdAt: 'asc' }, include: { _count: { select: { views: true } } } }),
      ids.size
        ? prisma.status.findMany({
            where: { userId: { in: [...ids] }, expiresAt: { gt: now } },
            orderBy: { createdAt: 'asc' },
            include: { user: { select: USER }, views: { where: { viewerId: me }, select: { id: true } } },
          })
        : Promise.resolve([]),
    ]);
    const groups = new Map<number, { user: { id: number; name: string | null; avatar: string | null }; items: unknown[]; unseen: number; lastAt: Date }>();
    for (const s of others) {
      const g = groups.get(s.userId) || { user: s.user, items: [], unseen: 0, lastAt: s.createdAt };
      const seen = s.views.length > 0;
      g.items.push({ id: s.id, type: s.type, text: s.text, bg: s.bg, mediaUrl: s.mediaUrl, createdAt: s.createdAt, expiresAt: s.expiresAt, seen });
      if (!seen) g.unseen += 1;
      if (s.createdAt > g.lastAt) g.lastAt = s.createdAt;
      groups.set(s.userId, g);
    }
    // Baxılmamışlar əvvəl, sonra ən yenilər.
    const feed = [...groups.values()].sort((a, b) => (Number(b.unseen > 0) - Number(a.unseen > 0)) || (b.lastAt.getTime() - a.lastAt.getTime()));
    res.json({
      success: true,
      mine: mine.map((s) => ({ id: s.id, type: s.type, text: s.text, bg: s.bg, mediaUrl: s.mediaUrl, createdAt: s.createdAt, expiresAt: s.expiresAt, viewCount: s._count.views })),
      feed,
      unseen: feed.reduce((n, g) => n + (g.unseen > 0 ? 1 : 0), 0),
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Yeni status: mətn və/və ya bir şəkil/video. 24 saat sonra silinir.
router.post('/statuses', postLimiter, adminAuth, chatUpload.single('media'), async (req: AuthRequest, res: Response) => {
  const file = (req as any).file as { filename: string; mimetype?: string } | undefined;
  try {
    const me = req.adminId!;
    const text = String(req.body.text || '').trim().slice(0, MAX_TEXT);
    const mime = file?.mimetype || '';
    if (file && !/^(image|video)\//.test(mime)) {
      removeFile(file.filename);
      res.status(400).json({ success: false, message: 'Statusa yalnız şəkil və ya video əlavə etmək olar' }); return;
    }
    if (!file && !text) { res.status(400).json({ success: false, message: 'Mətn yazın və ya şəkil əlavə edin' }); return; }
    await purgeExpired();
    const active = await prisma.status.count({ where: { userId: me, expiresAt: { gt: new Date() } } });
    if (active >= MAX_ACTIVE) {
      removeFile(file?.filename);
      res.status(400).json({ success: false, message: `Eyni anda ən çox ${MAX_ACTIVE} status ola bilər` }); return;
    }
    const bg = BGS.includes(String(req.body.bg)) ? String(req.body.bg) : BGS[0];
    const status = await prisma.status.create({
      data: {
        userId: me,
        type: file ? (mime.startsWith('video/') ? 'VIDEO' : 'IMAGE') : 'TEXT',
        text: text || null,
        bg: file ? null : bg,
        mediaUrl: file?.filename || null,
        expiresAt: new Date(Date.now() + TTL_MS),
      },
    });
    res.json({ success: true, status: { id: status.id, type: status.type, text: status.text, bg: status.bg, mediaUrl: status.mediaUrl, createdAt: status.createdAt, expiresAt: status.expiresAt, viewCount: 0 } });
  } catch (error: any) {
    removeFile(file?.filename);
    res.status(400).json({ success: false, message: error.message });
  }
});

// Baxıldı kimi qeyd et — yalnız görmə hüququ olan şəxs üçün.
router.post('/statuses/:id/view', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const me = req.adminId!;
    const id = parseInt(String(req.params.id));
    const s = await prisma.status.findUnique({ where: { id }, select: { userId: true, expiresAt: true } });
    if (!s || s.expiresAt < new Date()) { res.status(404).json({ success: false, message: 'Status tapılmadı' }); return; }
    if (s.userId === me) { res.json({ success: true }); return; }
    if (!(await audience(me)).has(s.userId)) { res.status(403).json({ success: false, message: 'Bu statusa baxa bilməzsiniz' }); return; }
    await prisma.statusView.upsert({ where: { statusId_viewerId: { statusId: id, viewerId: me } }, create: { statusId: id, viewerId: me }, update: {} });
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Kimlər baxıb — yalnız statusun sahibi görür (ad və şəkil; nömrə yox).
router.get('/statuses/:id/views', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const s = await prisma.status.findUnique({ where: { id }, select: { userId: true } });
    if (!s || s.userId !== req.adminId) { res.status(404).json({ success: false, message: 'Status tapılmadı' }); return; }
    const views = await prisma.statusView.findMany({ where: { statusId: id }, orderBy: { createdAt: 'desc' }, include: { viewer: { select: USER } } });
    res.json({ success: true, views: views.map((v) => ({ user: v.viewer, at: v.createdAt })) });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.delete('/statuses/:id', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseInt(String(req.params.id));
    const s = await prisma.status.findUnique({ where: { id }, select: { userId: true, mediaUrl: true } });
    if (!s || s.userId !== req.adminId) { res.status(404).json({ success: false, message: 'Status tapılmadı' }); return; }
    await prisma.status.delete({ where: { id } });
    removeFile(s.mediaUrl);
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
});

export default router;
