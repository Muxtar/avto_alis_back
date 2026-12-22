// SAYTDA OLMAYAN MAĞAZAYA XƏBƏR — alıcı sorğu göndərərkən Google siyahısından obyekt işarələyir.
//
// Qaydalar (spam şikayətinə qarşı):
//  • bir sorğuda ən çox 10 belə obyekt;
//  • heç nə avtomatik getmir — admin «Kənar əlaqə» bölməsində təsdiqləyir;
//  • yalnız SMS və yalnız mobil nömrəyə; nömrə Google-dan göndərmə anında soruşulur,
//    saxlanılmır və heç kimə (alıcıya, adminə) göstərilmir;
//  • bir mağazaya 7 gündə ən çox 1, ümumilikdə ən çox 2 SMS;
//  • «bir daha yazmayın» siyahısındakı nömrəyə yazılmır (PhoneOptOut);
//  • nömrə saytda qeydiyyatlıdırsa SMS əvəzinə saytdaxili bildiriş gedir.
import { PrismaClient, Prisma } from '@prisma/client';
import { isPlaceId, placePhone } from './googlePlaces';
import { normalizeAzPhone, phoneKeyOf } from './externalPhone';
import { sendSmsText } from './infobipSms';

const prisma = new PrismaClient();

export const OUTREACH_MAX_PER_TENDER = 10;   // hər biri ayrıca admin təsdiqindən keçir
export const OUTREACH_MAX_PER_PLACE = 2;
export const OUTREACH_GAP_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;
const SITE = (process.env.FRONTEND_URL || 'https://tradixai.io').replace(/\/$/, '');

/** Formadan gələn siyahı: JSON `[{placeId, name}]`. Yanlış və təkrar sətirlər atılır. */
export function parsePlaces(raw: unknown): { placeId: string; name: string }[] {
  let list: unknown = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { return []; } }
  if (!Array.isArray(list)) return [];
  const out: { placeId: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const x of list) {
    const placeId = (x as any)?.placeId;
    const name = String((x as any)?.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!isPlaceId(placeId) || name.length < 2 || seen.has(placeId)) continue;
    seen.add(placeId);
    out.push({ placeId, name });
    if (out.length >= OUTREACH_MAX_PER_TENDER) break;
  }
  return out;
}

/** Bu mağazaya indi yazmaq olarmı (həftəlik fasilə və ümumi hədd). */
async function placeBlock(placeId: string): Promise<string | null> {
  const sent = await prisma.tenderOutreach.findMany({
    where: { placeId, status: 'SENT', sentVia: 'sms' }, select: { sentAt: true }, orderBy: { sentAt: 'desc' }, take: OUTREACH_MAX_PER_PLACE,
  });
  if (sent.length >= OUTREACH_MAX_PER_PLACE) return `Bu mağazaya artıq ${OUTREACH_MAX_PER_PLACE} dəfə yazılıb`;
  const last = sent[0]?.sentAt;
  if (last && Date.now() - last.getTime() < OUTREACH_GAP_DAYS * DAY) return `Bu mağazaya son ${OUTREACH_GAP_DAYS} gündə artıq yazılıb`;
  return null;
}

/** Sorğu yaranandan sonra: işarələnmiş Google obyektləri admin növbəsinə düşür. Hədd dolmuş mağazalar atılır. */
export async function addOutreach(tenderId: number, places: { placeId: string; name: string }[]): Promise<number> {
  let n = 0;
  for (const p of places.slice(0, OUTREACH_MAX_PER_TENDER)) {
    if (await placeBlock(p.placeId)) continue;
    try {
      await prisma.tenderOutreach.create({ data: { tenderId, placeId: p.placeId, name: p.name } });
      n += 1;
    } catch { /* eyni sorğuda təkrar — nəzərə alınmır */ }
  }
  return n;
}

// SMS-də Azərbaycan hərfləri (ə, ş, ı…) mesajı Unicode-a çevirir: 160 əvəzinə 70 simvol/hissə,
// yəni eyni mətn 3 SMS pulu tutur. Ona görə mətn latın ASCII hərfləri ilə yazılır — 1 SMS.
const ASCII: Record<string, string> = { ə: 'e', Ə: 'E', ı: 'i', İ: 'I', ö: 'o', Ö: 'O', ü: 'u', Ü: 'U', ş: 's', Ş: 'S', ç: 'c', Ç: 'C', ğ: 'g', Ğ: 'G' };
const ascii = (v: string) => v.replace(/[əƏıİöÖüÜşŞçÇğĞ]/g, (c) => ASCII[c]).replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();

/** Mağazaya gedəcək mətn — reklam yox, konkret sorğu + imtina imkanı. Bir SMS-ə (160 simvol) sığır. */
export function outreachText(t: { id: number; title: string; city: string }): string {
  // Sayt hələlik yalnız «www» ilə açılır — çılpaq domen yönləndirilmir.
  const link = `${SITE.replace(/^https?:\/\//, '').replace(/^tradixai\.io$/, 'www.tradixai.io')}/sorgu/${t.id}`;
  const city = ascii(t.city).slice(0, 20);
  const fixed = `tradixai: ${city}, musteri "" axtarir. Qiymet verin: ${link} Imtina: STOP`;
  const room = Math.max(10, 160 - fixed.length);
  let title = ascii(t.title).replace(/"/g, '');
  if (title.length > room) title = title.slice(0, room - 3).trimEnd() + '...';
  return `tradixai: ${city}, musteri "${title}" axtarir. Qiymet verin: ${link} Imtina: STOP`;
}

async function userByPhoneKey(key: string): Promise<{ id: number } | null> {
  if (key.length !== 9) return null;
  const rows = await prisma.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT id FROM "User" WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = ${key} AND type != 'COURIER' LIMIT 1`,
  );
  return rows[0] || null;
}

const close = (id: number, note: string, admin: { id: number; name: string }) =>
  prisma.tenderOutreach.update({ where: { id }, data: { status: 'REJECTED', note, sentById: admin.id, sentByName: admin.name } });

/**
 * Admin təsdiqi: nömrəni Google-dan soruş → yoxla → SMS göndər (və ya saytdaxili bildiriş).
 * Göndərmək mümkün deyilsə sətir səbəbi ilə bağlanır (`closed`); müvəqqəti xətada açıq qalır.
 */
export async function sendOutreach(id: number, admin: { id: number; name: string }): Promise<{ ok: boolean; via?: 'sms' | 'site'; closed?: boolean; message: string }> {
  const o = await prisma.tenderOutreach.findUnique({ where: { id }, include: { tender: true } });
  if (!o) return { ok: false, message: 'Tapılmadı' };
  if (o.status !== 'PENDING') return { ok: false, message: 'Bu sətir artıq bağlanıb' };
  const t = o.tender;
  const shut = async (note: string) => { await close(o.id, note, admin); return { ok: false, closed: true, message: note }; };
  if (t.status !== 'OPEN' || t.endsAt.getTime() <= Date.now()) return shut('Sorğu artıq bağlanıb');
  const block = await placeBlock(o.placeId);
  if (block) return shut(block);

  const got = await placePhone(o.placeId);
  if (!got.ok) {
    return { ok: false, message: got.reason === 'disabled' ? 'Google açarı qoşulmayıb' : got.reason === 'limit' ? 'Google üçün gündəlik hədd dolub — sabah yenidən cəhd edin' : 'Google nömrəni qaytarmadı — bir az sonra yenidən cəhd edin' };
  }
  const phone = normalizeAzPhone(got.phone);
  if (!phone) return shut(got.phone ? 'Mağazanın nömrəsi mobil deyil — SMS getmir' : 'Google-da mağazanın nömrəsi yoxdur');
  const key = phoneKeyOf(phone);
  if (await prisma.phoneOptOut.findUnique({ where: { phoneKey: key } })) return shut('Nömrə sahibi mesaj almaqdan imtina edib');

  const done = (via: 'sms' | 'site') => prisma.tenderOutreach.update({
    where: { id: o.id }, data: { status: 'SENT', sentVia: via, sentById: admin.id, sentByName: admin.name, sentAt: new Date() },
  });
  const tellBuyer = () => prisma.notification.create({
    data: { userId: t.ownerId, type: 'SYSTEM', title: 'Mağazaya xəbər verildi', body: `«${o.name}» mağazasına «${t.title.slice(0, 80)}» sorğunuz barədə xəbər verildi.`, link: `/sorgu/${t.id}` },
  }).catch(() => {});

  // Nömrə saytda qeydiyyatlıdır — SMS lazım deyil, sorğu ona adi qaydada çatır.
  const user = await userByPhoneKey(key);
  if (user) {
    if (user.id !== t.ownerId) {
      await prisma.tenderTarget.createMany({ data: [{ tenderId: t.id, userId: user.id }], skipDuplicates: true });
      await prisma.notification.create({
        data: { userId: user.id, type: 'SYSTEM', title: `Yeni alış sorğusu: «${t.title.slice(0, 80)}»`, body: `${t.city} · müştəri sizin mağazanı seçib. Qiymət və şərtlərinizi yazın.`, link: `/sorgu/${t.id}` },
      }).catch(() => {});
    }
    await done('site');
    await tellBuyer();
    return { ok: true, via: 'site', message: 'Nömrə saytda qeydiyyatlıdır — bildiriş göndərildi' };
  }

  const r = await sendSmsText(phone, outreachText(t));
  if (!r.ok) return { ok: false, message: `SMS göndərilmədi: ${r.detail || r.error || 'xəta'}` };
  await done('sms');
  await tellBuyer();
  return { ok: true, via: 'sms', message: 'SMS göndərildi' };
}

export async function rejectOutreach(id: number, admin: { id: number; name: string }, note: string): Promise<boolean> {
  const o = await prisma.tenderOutreach.findUnique({ where: { id }, select: { status: true } });
  if (!o || o.status !== 'PENDING') return false;
  await close(id, note || 'Admin göndərməyi lazım bilmədi', admin);
  return true;
}

/** Admin mağazaya özü xəbər verib (zəng, WhatsApp və s.) — sətir «göndərildi» kimi bağlanır. */
export async function markOutreachManual(id: number, admin: { id: number; name: string }, note: string): Promise<boolean> {
  const o = await prisma.tenderOutreach.findUnique({ where: { id }, include: { tender: { select: { id: true, title: true, ownerId: true } } } });
  if (!o || o.status !== 'PENDING') return false;
  await prisma.tenderOutreach.update({ where: { id }, data: { status: 'SENT', sentVia: 'manual', note: note || null, sentById: admin.id, sentByName: admin.name, sentAt: new Date() } });
  await prisma.notification.create({
    data: { userId: o.tender.ownerId, type: 'SYSTEM', title: 'Mağazaya xəbər verildi', body: `«${o.name}» mağazasına «${o.tender.title.slice(0, 80)}» sorğunuz barədə xəbər verildi.`, link: `/sorgu/${o.tender.id}` },
  }).catch(() => {});
  return true;
}
