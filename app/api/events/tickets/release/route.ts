import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { Resend } from "resend";
import { getAdminServices } from "../../../../lib/firebase-admin";
import { isValidTicket, normalizeTicket } from "../../../../lib/tickets";

export const runtime = "nodejs";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

// Письмо гостю на латышском: роль сброшена, можно выбрать заново.
// Возвращает false, если отправка не настроена (нет RESEND_API_KEY или RESEND_FROM_EMAIL).
async function sendReleaseEmail(params: { email: string; firstName: string; ticketNumber: string; roleTitle: string; origin: string }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) return false;

  const greeting = params.firstName ? `Sveiki, ${escapeHtml(params.firstName)}!` : "Sveiki!";
  const roleLine = params.roleTitle ? `«${escapeHtml(params.roleTitle)}»` : "";
  const resend = new Resend(apiKey);
  const result = await resend.emails.send({
    from,
    to: [params.email],
    subject: "Tava loma Fake Wedding ir atiestatīta",
    html: `<!doctype html><html><body style="margin:0;padding:32px;background:#fff6ef;color:#4e0e18;font-family:Arial,sans-serif"><div style="max-width:560px;margin:auto;padding:36px;background:#fff;border:1px solid #e5c0b7"><p style="margin:0;color:#a12535;font-size:11px;font-weight:bold;letter-spacing:2px;text-transform:uppercase">Fake Wedding</p><h1 style="font-family:Georgia,serif;font-weight:500">${greeting}</h1><p style="line-height:1.6">Tava iepriekš izvēlētā loma ${roleLine} ir atiestatīta, un biļete <b>${escapeHtml(params.ticketNumber)}</b> atkal ir bez lomas.</p><p style="line-height:1.6">Vari izvēlēties savu lomu no jauna. Lapā «Izvēlies lomu» ievadi savu biļetes numuru un izvēlies brīvo lomu, kas tev patīk.</p><p style="margin:28px 0 0"><a href="${params.origin}/choose-role" style="display:inline-block;padding:14px 26px;background:#8e2637;color:#fff;text-decoration:none;border-radius:6px;font-weight:bold">Izvēlēties lomu</a></p></div></body></html>`,
  });
  if (result.error) throw new Error(result.error.message);
  return true;
}

async function requireAdmin(request: Request) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("UNAUTHORIZED");
  const { adminAuth, adminDb } = getAdminServices();
  const user = await adminAuth.verifyIdToken(token);
  const profile = await adminDb.collection("users").doc(user.uid).get();
  if (profile.data()?.role !== "admin") throw new Error("FORBIDDEN");
  return adminDb;
}

// Освобождает занятый билет: роль снова свободна, билет без гостя, участник удалён.
// Гостю отправляется письмо на латышском, что роль сброшена. Ошибка письма не отменяет освобождение.
// Клиент (запись для кабинета гостя) не трогаем: он мог появиться раньше или относиться к другим мероприятиям.
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { eventId?: string; ticketNumber?: string };
    const eventId = String(body.eventId ?? "").trim();
    const ticketNumber = normalizeTicket(String(body.ticketNumber ?? ""));
    if (!eventId || !isValidTicket(ticketNumber)) return NextResponse.json({ error: "Invalid ticket" }, { status: 400 });
    const adminDb = await requireAdmin(request);

    const eventRef = adminDb.collection("events").doc(eventId);
    const ticketRef = eventRef.collection("tickets").doc(ticketNumber);
    const participantRef = adminDb.collection("participants").doc(`ticket-${ticketNumber}`);

    const released = await adminDb.runTransaction(async (transaction) => {
      const ticket = await transaction.get(ticketRef);
      if (!ticket.exists) throw new Error("NOT_FOUND");
      if (ticket.data()?.status !== "claimed") throw new Error("NOT_CLAIMED");
      const data = ticket.data() ?? {};
      const roleId = String(data.roleId ?? "");
      let roleTitleLv = "";
      const participant = await transaction.get(participantRef);

      if (roleId) {
        const roleRef = eventRef.collection("roles").doc(roleId);
        const role = await transaction.get(roleRef);
        if (role.exists) {
          // Название для письма берём на латышском, как у роли в админке.
          roleTitleLv = String(role.data()?.translations?.lv?.title ?? role.data()?.title ?? "");
          transaction.update(roleRef, {
            isActive: true,
            claimedTicket: FieldValue.delete(),
            assignedAt: FieldValue.delete(),
          });
        }
      }

      if (participant.exists) transaction.delete(participantRef);
      transaction.update(eventRef, { participantCount: FieldValue.increment(-1) });
      transaction.update(ticketRef, {
        status: "free",
        roleId: FieldValue.delete(),
        roleTitle: FieldValue.delete(),
        firstName: FieldValue.delete(),
        lastName: FieldValue.delete(),
        email: FieldValue.delete(),
        phone: FieldValue.delete(),
        claimedAt: FieldValue.delete(),
      });

      return {
        email: String(data.email ?? ""),
        firstName: String(data.firstName ?? ""),
        roleTitle: roleTitleLv || String(data.roleTitle ?? ""),
      };
    });

    const origin = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") || new URL(request.url).origin;
    let emailSent = false;
    if (released.email) {
      try {
        emailSent = await sendReleaseEmail({ email: released.email, firstName: released.firstName, ticketNumber, roleTitle: released.roleTitle, origin });
      } catch (emailError) {
        console.error("Release email failed", emailError);
      }
    }

    return NextResponse.json({ ok: true, emailSent });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "NOT_FOUND") return NextResponse.json({ error: "Билет не найден." }, { status: 404 });
    if (message === "NOT_CLAIMED") return NextResponse.json({ error: "Билет уже свободен." }, { status: 409 });
    return NextResponse.json(
      { error: "Не удалось освободить роль." },
      { status: message === "UNAUTHORIZED" ? 401 : message === "FORBIDDEN" ? 403 : 500 },
    );
  }
}
