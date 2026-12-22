import { Router, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { adminAuth, AuthRequest } from '../middleware/auth';

// ÇAT ARXİVİ — söhbəti yalnız özündə əsas siyahıdan «Arxiv»ə köçürür. Mesajlara toxunmur,
// qarşı tərəf heç nə görmür. Açar siyahı sətrinin açarıdır (bax: ChatArchive modeli).
const router = Router();
const prisma = new PrismaClient();

const KEY_RE = /^(direct|group)-[A-Za-z0-9:_-]{1,60}$/;
const MAX_ARCHIVED = 500;

router.get('/me/chat-archive', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await prisma.chatArchive.findMany({ where: { userId: req.adminId! }, select: { chatKey: true } });
    res.json({ success: true, keys: rows.map((r) => r.chatKey) });
  } catch {
    res.status(500).json({ success: false, message: 'Xəta baş verdi' });
  }
});

router.put('/me/chat-archive', adminAuth, async (req: AuthRequest, res: Response) => {
  try {
    const key = String(req.body?.key || '');
    const archived = req.body?.archived !== false;
    if (!KEY_RE.test(key)) return res.status(400).json({ success: false, message: 'Yanlış söhbət' });
    const userId = req.adminId!;
    if (archived) {
      const count = await prisma.chatArchive.count({ where: { userId } });
      if (count >= MAX_ARCHIVED) return res.status(400).json({ success: false, message: 'Arxiv doludur' });
      await prisma.chatArchive.upsert({ where: { userId_chatKey: { userId, chatKey: key } }, create: { userId, chatKey: key }, update: {} });
    } else {
      await prisma.chatArchive.deleteMany({ where: { userId, chatKey: key } });
    }
    res.json({ success: true, archived });
  } catch {
    res.status(500).json({ success: false, message: 'Xəta baş verdi' });
  }
});

export default router;
