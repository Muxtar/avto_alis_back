// ADMIN — saytda olmayan mağazalara sorğu xəbəri (bax: services/tenderOutreach.ts).
import { Router, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { requirePermission, AuthRequest } from '../middleware/auth';
import { isSmsConfigured } from '../services/infobipSms';
import { placesEnabled } from '../services/googlePlaces';
import { outreachText, sendOutreach, rejectOutreach } from '../services/tenderOutreach';

const router = Router();
const prisma = new PrismaClient();
const who = (req: AuthRequest) => ({ id: req.adminId!, name: req.adminName || 'Admin' });

router.get('/admin/tender-outreach', requirePermission('outreach'), async (req: AuthRequest, res: Response) => {
  try {
    const status = String(req.query.status || 'PENDING').toUpperCase();
    const where = ['PENDING', 'SENT', 'REJECTED'].includes(status) ? { status } : {};
    const [rows, pending] = await Promise.all([
      prisma.tenderOutreach.findMany({
        where, orderBy: { createdAt: 'desc' }, take: 200,
        include: { tender: { select: { id: true, title: true, city: true, status: true, endsAt: true, categories: true, category: true, owner: { select: { id: true, name: true } } } } },
      }),
      prisma.tenderOutreach.count({ where: { status: 'PENDING' } }),
    ]);
    res.json({
      success: true, pending, smsConfigured: isSmsConfigured(), placesConfigured: placesEnabled(),
      items: rows.map((o) => ({
        id: o.id, placeId: o.placeId, name: o.name, status: o.status, sentVia: o.sentVia, note: o.note,
        sentByName: o.sentByName, sentAt: o.sentAt, createdAt: o.createdAt,
        mapsUrl: `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(o.placeId)}`,
        text: outreachText(o.tender),
        tender: {
          id: o.tender.id, title: o.tender.title, city: o.tender.city, endsAt: o.tender.endsAt,
          open: o.tender.status === 'OPEN' && o.tender.endsAt.getTime() > Date.now(),
          categories: o.tender.categories?.length ? o.tender.categories : [o.tender.category],
          owner: o.tender.owner,
        },
      })),
    });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

router.post('/admin/tender-outreach/:id/send', requirePermission('outreach'), async (req: AuthRequest, res: Response) => {
  try {
    const r = await sendOutreach(parseInt(String(req.params.id)), who(req));
    res.status(r.ok || r.closed ? 200 : 400).json({ success: r.ok, closed: !!r.closed, via: r.via || null, message: r.message });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

router.post('/admin/tender-outreach/:id/reject', requirePermission('outreach'), async (req: AuthRequest, res: Response) => {
  try {
    const ok = await rejectOutreach(parseInt(String(req.params.id)), who(req), String(req.body?.note || '').trim().slice(0, 300));
    res.status(ok ? 200 : 400).json({ success: ok, message: ok ? 'Bağlandı' : 'Bu sətir artıq bağlanıb' });
  } catch (e: any) { res.status(400).json({ success: false, message: e.message }); }
});

export default router;
