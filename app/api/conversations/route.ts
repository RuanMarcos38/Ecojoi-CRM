import { whatsappPhoneVariants } from '@/lib/whatsapp-phone-variants';
import { canViewTeamAttendance } from '@/lib/attendance-access';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { requirePermission } from '@/lib/auth/context';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireFeature } from '@/lib/server/feature';

const BUCKET = 'ecojoi-message-attachments';
const createSchema = z.object({
  contact_id: z.string().uuid().optional(),
  phone: z.string().trim().min(1).max(40).optional(),
  name: z.string().trim().min(2).max(140).optional(),
  channel: z.enum(['internal', 'whatsapp', 'instagram', 'facebook', 'email']).default('internal')
}).refine(body => Boolean(body.contact_id) !== Boolean(body.phone) && (!body.phone || body.channel === 'whatsapp') && (!body.name || Boolean(body.phone)));

function normalizeWhatsAppPhone(raw: string) {
  if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  const local = !raw.startsWith('+') && (digits.length === 10 || digits.length === 11);
  const normalized = local ? `55${digits}` : digits;
  return /^[1-9]\d{7,14}$/.test(normalized) ? `+${normalized}` : null;
}

export async function GET(request: Request) {
  try {
    const ctx = await requirePermission('conversations.view');
    await requireFeature(ctx, 'atendimento');
    const supabase = await createClient();
    const params = new URL(request.url).searchParams;
    const target = params.get('id');
    const quoted = params.get('quoted');
    const hydrate = params.get('hydrate');
    const search = params.get('search')?.trim().slice(0, 120);
    if (quoted !== null && (!target || !quoted.trim() || quoted.length > 512)) {
      return NextResponse.json({ error: 'invalid_payload' }, { status: 400 });
    }
    if (target && !z.string().uuid().safeParse(target).success) return NextResponse.json({ error: 'invalid_payload' }, { status: 400 });
    let query = supabase
      .from('conversations')
      .select('id,status,channel,assigned_to,attendance_state,attendance_changed_at,updated_at,last_inbound_at,last_outbound_at,first_response_at,sla_due_at,ai_summary,ai_next_action,ai_summary_updated_at,assignee:profiles!conversations_assigned_to_fkey(id,full_name),contact:contacts(id,name,email,phone,source,owner_id,attribution,lead_score,lead_temperature,contact_tags(tag:tags(id,name))),messages(id,provider_message_id,reply_to_provider_id,whatsapp_reaction,sender_user_id,sent_by_ai,direction,body,status,message_type,attachment_path,attachment_name,attachment_mime,attachment_size,audio_duration_ms,created_at)')
      .eq('tenant_id', ctx.tenantId);
    if (!canViewTeamAttendance(ctx.role)) {
      query = query.or(`assigned_to.eq.${ctx.userId},and(assigned_to.is.null,status.neq.closed,attendance_state.in.(waiting,automatic))`);
    }
    if (target) query = query.eq('id', target);
    if (!target && search && search.length >= 2) {
      const { data: matches, error: searchError } = await supabase.rpc('search_attendance_conversations', {
        p_tenant: ctx.tenantId, p_term: search, p_assignee: canViewTeamAttendance(ctx.role) ? null : ctx.userId
      });
      if (searchError) throw searchError;
      const ids = ((matches ?? []) as { id: string }[]).map(match => match.id);
      if (!ids.length) return NextResponse.json({ data: [] });
      query = query.in('id', ids);
    }
    if (quoted) query = query.eq('messages.provider_message_id', quoted.trim());
    const { data, error } = await query.order('updated_at', { ascending: false }).limit(target ? 1 : 100);

    if (error) throw error;
    const detailed = !target && hydrate !== null ? (data ?? []).filter(conversation => conversation.id === hydrate) : data ?? [];
    const senderIds = [...new Set(detailed.flatMap(conversation =>
      (conversation.messages ?? []).flatMap(message => message.sender_user_id ? [String(message.sender_user_id)] : [])
    ))];
    const names = new Map<string, string>();
    if (senderIds.length) {
      const admin = createAdminClient();
      for (let start = 0; start < senderIds.length; start += 100) {
        const { data: senders } = await admin.from('profiles').select('id,full_name')
          .eq('tenant_id', ctx.tenantId).in('id', senderIds.slice(start, start + 100));
        for (const sender of senders ?? []) names.set(sender.id, sender.full_name);
      }
    }

    const paths = [...new Set(detailed.flatMap(conversation =>
      (conversation.messages ?? []).flatMap(message => message.attachment_path ? [String(message.attachment_path)] : [])
    ))];
    const signedUrls = new Map<string, string>();
    for (let start = 0; start < paths.length; start += 100) {
      const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrls(paths.slice(start, start + 100), 3600);
      for (const item of signed ?? []) {
        if (item.path && item.signedUrl && !item.error) signedUrls.set(item.path, item.signedUrl);
      }
    }

    const hydrated = (data ?? []).map(conversation => {
      const messages = (conversation.messages ?? []).map(message => ({
        ...message,
        sender_name: names.get(message.sender_user_id) ?? null,
        attachment_url: signedUrls.get(message.attachment_path) ?? null
      }));
      messages.sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)));
      return { ...conversation, messages };
    });
    return NextResponse.json({ data: hydrated });
  } catch (e) {
    if (e instanceof Response) return e;
    return NextResponse.json({ error: 'conversation_fetch_failed' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requirePermission('conversations.create');
    await requireFeature(ctx, 'atendimento');
    const body = createSchema.parse(await req.json());
    const supabase = await createClient();

    let contactId = body.contact_id;
    let createdContact = false;
    let phone: string | null = null;
    if (body.phone) {
      phone = normalizeWhatsAppPhone(body.phone);
      if (!phone) return NextResponse.json({ error: 'invalid_phone' }, { status: 400 });
      const digits = phone.slice(1);
      const { data: channelContact, error: channelError } = await createAdminClient().from('contact_channels')
        .select('contact_id').eq('tenant_id', ctx.tenantId).eq('channel', 'whatsapp').in('external_id', whatsappPhoneVariants(phone).filter(value => /^55\d{10,11}$/.test(value) || value === digits)).order('created_at').limit(1).maybeSingle();
      if (channelError) throw channelError;
      contactId = channelContact?.contact_id;
      if (!contactId) {
        const { data: match, error: matchError } = await supabase.from('contacts')
          .select('id').eq('tenant_id', ctx.tenantId).in('phone', whatsappPhoneVariants(phone, body.phone))
          .order('created_at', { ascending: true }).limit(1).maybeSingle();
        if (matchError) throw matchError;
        contactId = match?.id;
      }
      if (!contactId) {
        await requirePermission('contacts.create');
        const { data: saved, error: saveError } = await supabase.from('contacts')
          .insert({ tenant_id: ctx.tenantId, created_by: ctx.userId, owner_id: ctx.userId,
            name: body.name ?? `WhatsApp ${digits.slice(-4)}`, phone, status: 'lead', source: 'WhatsApp' })
          .select('id').single();
        if (saveError) throw saveError;
        contactId = saved.id;
        createdContact = true;
      }
    }

    const { data: contact, error: contactError } = await supabase.from('contacts').select('id,phone,name')
      .eq('id', contactId).eq('tenant_id', ctx.tenantId).maybeSingle();
    if (contactError) throw contactError;
    if (!contact) return NextResponse.json({ error: 'contact_not_found' }, { status: 404 });

    if (body.name && !createdContact && body.name !== contact.name) {
      await requirePermission('contacts.update');
      const { data: updated, error: nameError } = await supabase.from('contacts')
        .update({ name: body.name, updated_at: new Date().toISOString() })
        .eq('tenant_id', ctx.tenantId).eq('id', contact.id).select('id').maybeSingle();
      if (nameError) throw nameError;
      if (!updated) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }

    if (body.channel === 'whatsapp' || body.channel === 'internal') {
      const { data: existing, error: lookupError } = await supabase.from('conversations')
        .select('id,attendance_state,assigned_to').eq('tenant_id', ctx.tenantId).eq('contact_id', contact.id)
        .eq('channel', body.channel).neq('status', 'closed')
        .order('last_inbound_at', { ascending: false, nullsFirst: false })
        .order('last_outbound_at', { ascending: false, nullsFirst: false })
        .order('updated_at', { ascending: false }).limit(1).maybeSingle();
      if (lookupError) throw lookupError;
      if (existing?.assigned_to && existing.assigned_to !== ctx.userId) return NextResponse.json({ error: 'conversation_assigned_elsewhere' }, { status: 409 });
      if (existing) return NextResponse.json({ data: existing });
      if (body.channel === 'whatsapp' && !phone && !contact.phone) return NextResponse.json({ error: 'phone_required' }, { status: 409 });
    }

    const { data, error } = await supabase
      .from('conversations')
      .insert({
        tenant_id: ctx.tenantId,
        contact_id: contact.id,
        channel: body.channel,
        status: 'open',
        assigned_to: ctx.userId,
        attendance_state: 'in_service',
        attendance_changed_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error) throw error;
    return NextResponse.json({ data }, { status: 201 });
  } catch (e) {
    if (e instanceof Response) return e;
    if (e instanceof z.ZodError) return NextResponse.json({ error: 'invalid_payload' }, { status: 400 });
    return NextResponse.json({ error: 'conversation_create_failed' }, { status: 500 });
  }
}
