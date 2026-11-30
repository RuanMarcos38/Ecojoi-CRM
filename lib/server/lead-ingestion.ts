import { whatsappPhoneVariants } from '@/lib/whatsapp-phone-variants';
import { hasAttendanceCapacity } from '@/lib/server/attendance-capacity';
import { findAttendanceSurvey, parseAttendanceRating, saveAttendanceRating } from '@/lib/server/attendance-survey';
import { sendWhatsAppText } from '@/lib/server/whatsapp';
import { createAdminClient } from '@/lib/supabase/admin';

export type InboundChannel = 'internal' | 'whatsapp' | 'instagram' | 'facebook' | 'email' | 'external';

type Attribution = Record<string, unknown>;

type IngestLeadInput = {
  tenantId: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  source?: string | null;
  attribution?: Attribution | null;
  channel?: InboundChannel;
  externalId?: string | null;
  externalName?: string | null;
  message?: string | null;
  providerMessageId?: string | null;
  replyToProviderId?: string | null;
  messageType?: 'text' | 'image' | 'audio' | 'file' | 'system';
  attachment?: {
    path?: string | null;
    name?: string | null;
    mime?: string | null;
    size?: number | null;
  } | null;
  createConversation?: boolean;
  contactOnly?: boolean;
  suppressWelcome?: boolean;
  preserveExisting?: boolean;
  historicalMessage?: { direction: 'inbound' | 'outbound'; sentAt: string };
};

function clean(value?: string | null) {
  const v = value?.trim();
  return v || null;
}

function normalizePhone(value?: string | null) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return null;
  return `+${digits}`;
}

function genericName(channel: InboundChannel, externalId?: string | null) {
  if (channel === 'whatsapp') return externalId ? `WhatsApp ${externalId.slice(-4)}` : 'Contato WhatsApp';
  if (channel === 'instagram') return 'Contato Instagram';
  if (channel === 'facebook') return 'Contato Facebook';
  return 'Novo contato';
}

function leadScore(input: {
  phone?: string | null;
  email?: string | null;
  source?: string | null;
  channel: InboundChannel;
  message?: string | null;
  attribution?: Attribution | null;
}) {
  let score = 10;
  if (input.phone) score += 20;
  if (input.email) score += 15;
  if (input.message?.trim()) score += 15;
  if (['whatsapp','instagram','facebook'].includes(input.channel)) score += 15;
  if (/meta|google|ads/i.test(input.source ?? '')) score += 10;
  const attribution = input.attribution ?? {};
  if (attribution.utm_campaign || attribution.gclid || attribution.fbclid) score += 10;
  return Math.min(100, score);
}

function leadTemperature(score: number) {
  return score >= 70 ? 'hot' : score >= 40 ? 'warm' : 'cold';
}

async function nextAssignee(admin: ReturnType<typeof createAdminClient>, tenantId: string) {
  const { data, error } = await admin.rpc('next_lead_assignee', { p_tenant_id: tenantId });
  if (error) {
    console.error('[CRM] Falha na distribuição automática de leads.', error.code);
    return null;
  }
  return typeof data === 'string' ? data : null;
}

async function findContactByIdentity(
  admin: ReturnType<typeof createAdminClient>,
  tenantId: string,
  channel: InboundChannel,
  externalId?: string | null
) {
  if (!externalId || channel === 'internal') return null;
  const { data } = await admin
    .from('contact_channels')
    .select('contact_id')
    .eq('tenant_id', tenantId)
    .eq('channel', channel === 'external' ? 'external' : channel)
    .eq('external_id', externalId)
    .limit(1)
    .maybeSingle();
  return data?.contact_id ?? null;
}

async function findContactByPhoneOrEmail(
  admin: ReturnType<typeof createAdminClient>,
  tenantId: string,
  phone?: string | null,
  email?: string | null
) {
  if (phone) {
    const { data } = await admin
      .from('contacts')
      .select('id')
      .eq('tenant_id', tenantId)
      .in('phone', whatsappPhoneVariants(phone))
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (data?.id) return data.id;
  }

  if (email) {
    const { data } = await admin
      .from('contacts')
      .select('id')
      .eq('tenant_id', tenantId)
      .ilike('email', email)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (data?.id) return data.id;
  }

  return null;
}

async function sendAttendanceWelcome(
  admin: ReturnType<typeof createAdminClient>,
  tenantId: string,
  conversationId: string,
  phone: string,
  customerName: string | null,
  assigneeId: string | null
) {
  let attendant: string | null = null;
  if (assigneeId) {
    const { data: profile } = await admin.from('profiles').select('full_name')
      .eq('tenant_id', tenantId).eq('id', assigneeId).eq('active', true).maybeSingle();
    attendant = clean(profile?.full_name);
  }
  const greeting = `Olá${customerName ? `, ${customerName}` : ''}!`;
  const body = attendant
    ? `${greeting} Aqui é ${attendant}, da Ecojoi. 😊 Recebi sua mensagem e vou dar continuidade ao seu atendimento por aqui.`
    : `${greeting} Seja bem-vindo à Ecojoi. 😊 Já recebemos sua mensagem e vamos dar continuidade ao seu atendimento por aqui.`;
  const { data: message, error } = await admin.from('messages').insert({
    tenant_id: tenantId, conversation_id: conversationId, direction: 'outbound',
    body, status: 'queued', message_type: 'text',
    ...(attendant ? { sender_user_id: assigneeId } : {})
  }).select('id').single();
  if (error) throw error;

  let providerMessageId: string | null = null;
  try {
    const result = await sendWhatsAppText(tenantId, phone, body);
    if (result.delivered) providerMessageId = result.providerMessageId ?? null;
  } finally {
    const { error: updateError } = await admin.from('messages')
      .update({ status: providerMessageId ? 'sent' : 'failed', provider_message_id: providerMessageId })
      .eq('tenant_id', tenantId).eq('id', message.id);
    if (updateError) throw updateError;
  }
}

export async function ingestLead(input: IngestLeadInput) {
  const admin = createAdminClient();
  const channel = input.channel ?? 'internal';
  const outboundHistory = input.historicalMessage?.direction === 'outbound';
  const phone = normalizePhone(input.phone);
  const email = clean(input.email)?.toLowerCase() ?? null;
  const externalId = clean(input.externalId);
  const providedName = clean(input.name) ?? clean(input.externalName);
  const name = providedName ?? genericName(channel, externalId);
  const source = clean(input.source) ?? (
    channel === 'whatsapp' ? 'WhatsApp' :
    channel === 'instagram' ? 'Instagram' :
    channel === 'facebook' ? 'Facebook' :
    channel === 'email' ? 'E-mail' :
    channel === 'external' ? 'Integração externa' : 'CRM'
  );

  let contactId = await findContactByIdentity(admin, input.tenantId, channel, externalId);
  if (channel === 'whatsapp' && phone) {
    const { data: equivalent, error } = await admin.from('contacts').select('id')
      .eq('tenant_id', input.tenantId).in('phone', whatsappPhoneVariants(phone));
    if (error) throw error;
    const ids = [...new Set([...(contactId ? [contactId] : []), ...(equivalent ?? []).map(row => row.id)])];
    if (ids.length > 1) {
      const { data: existing, error: lookupError } = await admin.from('conversations').select('contact_id')
        .eq('tenant_id', input.tenantId).eq('channel', 'whatsapp').neq('status', 'closed')
        .in('contact_id', ids).order('updated_at', { ascending: false }).limit(1).maybeSingle();
      if (lookupError) throw lookupError;
      if (existing) contactId = existing.contact_id;
    }
  }
  if (!contactId) contactId = await findContactByPhoneOrEmail(admin, input.tenantId, phone, email);

  let ownerId: string | null = null;
  const computedScore = leadScore({ phone, email, source, channel, message: input.message, attribution: input.attribution });
  const computedTemperature = leadTemperature(computedScore);
  let isNewContact = false;
  let promotedImport = false;

  if (contactId) {
    const { data: current, error: currentError } = await admin
      .from('contacts')
      .select('id,name,email,phone,source,status,attribution,owner_id,lead_score')
      .eq('tenant_id', input.tenantId)
      .eq('id', contactId)
      .single();
    if (currentError) throw currentError;

    ownerId = current.owner_id ?? null;
    if (!ownerId && !input.preserveExisting) ownerId = await nextAssignee(admin, input.tenantId);

    const mergedAttribution = {
      ...(current.attribution && typeof current.attribution === 'object' ? current.attribution : {}),
      ...(input.attribution ?? {})
    };

    const shouldPromote = !outboundHistory && channel === 'whatsapp' && Boolean(input.providerMessageId)
      && current.status === 'active' && mergedAttribution.waiting_for_whatsapp === true;
    const defaultWhatsAppName = /^(WhatsApp(?: \d{4})?|Contato WhatsApp)$/i.test(current.name?.trim() ?? '');
    const refreshedName = input.preserveExisting
      ? current.name
      : channel === 'whatsapp'
        ? (defaultWhatsAppName && providedName ? providedName : current.name)
        : providedName ?? current.name;
    const { error: updateError } = await admin
      .from('contacts')
      .update({
        name: refreshedName,
        email: input.preserveExisting ? current.email || email : email ?? current.email,
        phone: input.preserveExisting ? current.phone || phone : phone ?? current.phone,
        source: current.source || source,
        attribution: mergedAttribution,
        owner_id: ownerId,
        lead_score: Math.max(Number(current.lead_score ?? 0), computedScore),
        lead_temperature: leadTemperature(Math.max(Number(current.lead_score ?? 0), computedScore)),
        updated_at: new Date().toISOString()
      })
      .eq('tenant_id', input.tenantId)
      .eq('id', contactId);
    if (updateError) throw updateError;
    if (shouldPromote) {
      const attribution = { ...mergedAttribution };
      delete attribution.waiting_for_whatsapp;
      const { data: promoted, error } = await admin.from('contacts').update({ status: 'lead', attribution })
        .eq('tenant_id', input.tenantId).eq('id', contactId).eq('status', 'active')
        .contains('attribution', { waiting_for_whatsapp: true }).select('id').maybeSingle();
      if (error) throw error;
      promotedImport = Boolean(promoted);
    }
  } else {
    isNewContact = true;
    ownerId = input.contactOnly ? null : await nextAssignee(admin, input.tenantId);
    const { data: created, error: createError } = await admin
      .from('contacts')
      .insert({
        tenant_id: input.tenantId,
        name,
        email,
        phone,
        source,
        status: input.contactOnly ? 'active' : 'lead',
        attribution: { ...(input.attribution ?? {}), ...(input.contactOnly ? { waiting_for_whatsapp: true } : {}) },
        owner_id: ownerId,
        lead_score: computedScore,
        lead_temperature: computedTemperature
      })
      .select('id')
      .single();
    if (createError) throw createError;
    contactId = created.id;
  }

  if (externalId && channel !== 'internal') {
    const identityChannel = channel === 'external' ? 'external' : channel;
    const { error: identityError } = await admin
      .from('contact_channels')
      .upsert({
        tenant_id: input.tenantId,
        contact_id: contactId,
        channel: identityChannel,
        external_id: externalId,
        display_name: clean(input.externalName) ?? name,
        metadata: { source }
      }, { onConflict: 'tenant_id,channel,external_id' });
    if (identityError) throw identityError;
  }

  const shouldCreateConversation = input.createConversation ?? Boolean(input.message || channel !== 'internal');
  let conversationId: string | null = null;

  const rating = !outboundHistory && channel === 'whatsapp' && input.providerMessageId && (!input.messageType || input.messageType === 'text')
    ? parseAttendanceRating(input.message) : undefined;
  const survey = rating !== undefined
    ? await findAttendanceSurvey(admin, input.tenantId, contactId, input.replyToProviderId, phone, input.historicalMessage?.sentAt) : null;
  if (survey) conversationId = survey.conversation_id;

  if (shouldCreateConversation && !survey) {
    const crmChannel = channel === 'external' ? 'internal' : channel;
    const { data: openConversation, error: openConversationError } = await admin
      .from('conversations')
      .select('id,assigned_to,attendance_state,ai_next_action')
      .eq('tenant_id', input.tenantId)
      .eq('contact_id', contactId)
      .eq('channel', crmChannel)
      .neq('status', 'closed')
      .order('last_inbound_at', { ascending: false, nullsFirst: false })
      .order('last_outbound_at', { ascending: false, nullsFirst: false })
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (openConversationError) throw openConversationError;
    const { data: settings } = crmChannel === 'whatsapp' && !input.historicalMessage && !openConversation
      ? await admin.from('tenant_settings').select('ai_agent_config').eq('tenant_id', input.tenantId).maybeSingle()
      : { data: null };
    const startAutomatic = settings?.ai_agent_config?.auto_triage_new_whatsapp === true;
    const eligibleOwner = ownerId && crmChannel === 'whatsapp' && (!openConversation || openConversation.attendance_state === 'waiting')
      ? (await hasAttendanceCapacity(input.tenantId, ownerId, true).catch(() => false) ? ownerId : null) : ownerId;
    if (openConversation?.id) {
      conversationId = openConversation.id;
      if (!outboundHistory && !openConversation.assigned_to && openConversation.attendance_state === 'waiting' && openConversation.ai_next_action !== 'aguardando_vendedor' && eligibleOwner) {
        await admin
          .from('conversations')
          .update({
            assigned_to: eligibleOwner,
            attendance_state: 'in_service',
            attendance_changed_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          })
          .eq('tenant_id', input.tenantId)
          .eq('id', conversationId)
          .is('assigned_to', null)
          .eq('attendance_state', 'waiting');
      }
    } else {
      const { data: createdConversation, error: conversationError } = await admin
        .from('conversations')
        .insert({
          tenant_id: input.tenantId,
          contact_id: contactId,
          channel: crmChannel,
          status: 'open',
          assigned_to: startAutomatic ? null : eligibleOwner,
          attendance_state: startAutomatic ? 'automatic' : eligibleOwner ? 'in_service' : 'waiting',
          attendance_changed_at: new Date().toISOString()
        })
        .select('id')
        .single();
      if (conversationError) throw conversationError;
      conversationId = createdConversation.id;
    }
  }

  if (conversationId && input.providerMessageId) {
    const { data: existing } = await admin
      .from('messages')
      .select('id')
      .eq('tenant_id', input.tenantId)
      .eq('provider_message_id', input.providerMessageId)
      .limit(1)
      .maybeSingle();

    if (!existing?.id) {
      const type = input.messageType ?? 'text';
      const body = clean(input.message) ?? (
        type === 'audio' ? 'Mensagem de voz' :
        type === 'image' ? 'Imagem recebida' :
        type === 'file' ? input.attachment?.name ?? 'Arquivo recebido' : ''
      );

      const { error: messageError } = await admin.from('messages').insert({
        tenant_id: input.tenantId,
        conversation_id: conversationId,
        direction: outboundHistory ? 'outbound' : 'inbound',
        body,
        status: outboundHistory ? 'sent' : 'received',
        ...(input.historicalMessage ? { created_at: input.historicalMessage.sentAt } : {}),
        provider_message_id: input.providerMessageId,
        ...(input.replyToProviderId ? { reply_to_provider_id: input.replyToProviderId } : {}),
        message_type: type,
        attachment_path: input.attachment?.path ?? null,
        attachment_name: input.attachment?.name ?? null,
        attachment_mime: input.attachment?.mime ?? null,
        attachment_size: input.attachment?.size ?? null
      });
      if (messageError) throw messageError;
    }
  } else if (conversationId && clean(input.message)) {
    const { error: messageError } = await admin.from('messages').insert({
      tenant_id: input.tenantId,
      conversation_id: conversationId,
      direction: 'inbound',
      body: clean(input.message),
      status: 'received',
      message_type: input.messageType ?? 'text'
    });
    if (messageError) throw messageError;
  }

  if (survey && rating !== undefined) {
    await saveAttendanceRating(admin, input.tenantId, survey, rating, phone).catch(() => { console.warn('[attendance-survey] Falha ao registrar nota ou enviar convite'); });
  }

  if (conversationId && input.historicalMessage && !survey) {
    const activity = outboundHistory ? 'last_outbound_at' : 'last_inbound_at';
    const { sentAt } = input.historicalMessage;
    const { error } = await admin.from('conversations')
      .update({ [activity]: sentAt, updated_at: new Date().toISOString() })
      .eq('tenant_id', input.tenantId).eq('id', conversationId)
      .or(`${activity}.is.null,${activity}.lt.${sentAt}`);
    if (error) throw error;
  }

  if (conversationId && !survey && !input.historicalMessage) {
    const now = new Date().toISOString();
    if (channel === 'whatsapp' && input.providerMessageId && phone && !input.suppressWelcome) {
      // Only one inbound event can move the conversation from no inbound messages to its first.
      const { data: firstInbound, error: claimError } = await admin.from('conversations')
        .update({ last_inbound_at: now, updated_at: now })
        .eq('tenant_id', input.tenantId).eq('id', conversationId).neq('status', 'closed')
        .is('last_inbound_at', null).select('id,assigned_to,attendance_state').maybeSingle();
      if (claimError) console.warn('[attendance] Falha ao verificar primeiro contato');
      if (firstInbound && firstInbound.attendance_state !== 'automatic') {
        const assigneeId = firstInbound.attendance_state === 'in_service' ? firstInbound.assigned_to : null;
        await sendAttendanceWelcome(admin, input.tenantId, conversationId, phone, providedName, assigneeId).catch(() => {
          console.warn('[attendance] Falha ao enviar boas-vindas');
        });
      }
    }
    await admin
      .from('conversations')
      .update({
        updated_at: now,
        ...(input.message || input.providerMessageId ? { last_inbound_at: now } : {})
      })
      .eq('tenant_id', input.tenantId)
      .eq('id', conversationId);
  }

  if ((isNewContact && !input.contactOnly) || promotedImport) {
    await admin
      .from('notifications')
      .insert({
        tenant_id: input.tenantId,
        user_id: ownerId,
        type: 'lead_created',
        title: 'Novo lead recebido',
        body: `${name} entrou por ${promotedImport ? 'WhatsApp' : source}.`,
        entity_type: 'contact',
        entity_id: contactId,
        priority: computedTemperature === 'hot' ? 'high' : 'normal'
      });
  }

  const { data: contact } = await admin
    .from('contacts')
    .select('id,name,email,phone,source,status,owner_id,attribution,lead_score,lead_temperature,created_at')
    .eq('tenant_id', input.tenantId)
    .eq('id', contactId)
    .single();

  return { contact, conversationId, assignedTo: ownerId, isSurveyReply: Boolean(survey) };
}
