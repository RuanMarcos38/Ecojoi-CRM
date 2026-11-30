import { createAdminClient } from '@/lib/supabase/admin';
import { recordN8nExecution } from '@/lib/server/n8n';

type AgentEvent = {
  tenantId: string;
  conversationId: string;
  state: 'waiting' | 'in_service' | 'automatic';
  channel?: string | null;
  contact?: unknown;
  messages?: unknown[];
  eventName?: string;
  sendWebhookReply?: boolean;
};

async function resolveBridge(tenantId: string) {
  const admin = createAdminClient();
  try {
    const { data } = await admin
      .from('tenant_settings')
      .select('n8n_ai_enabled,n8n_webhook_url,n8n_workflow_id,ai_agent_config')
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (data?.n8n_ai_enabled === true && data?.n8n_webhook_url?.trim()) {
      return {
        endpoint: data.n8n_webhook_url.trim(),
        token: process.env.N8N_WEBHOOK_TOKEN?.trim() || process.env.AI_AGENT_WEBHOOK_TOKEN?.trim() || '',
        source: 'n8n',
        workflowId: data.n8n_workflow_id?.trim() || null,
        config: data.ai_agent_config ?? {}
      };
    }

    return {
      endpoint: process.env.AI_AGENT_WEBHOOK_URL?.trim() || '',
      token: process.env.AI_AGENT_WEBHOOK_TOKEN?.trim() || process.env.N8N_WEBHOOK_TOKEN?.trim() || '',
      source: 'default',
      workflowId: null,
      config: data?.ai_agent_config ?? {}
    };
  } catch {
    return {
      endpoint: process.env.AI_AGENT_WEBHOOK_URL?.trim() || '',
      token: process.env.AI_AGENT_WEBHOOK_TOKEN?.trim() || process.env.N8N_WEBHOOK_TOKEN?.trim() || '',
      source: 'default',
      workflowId: null,
      config: {}
    };
  }
}

export async function interpretAgentAttachment(input: {
  tenantId: string;
  conversationId: string;
  path: string;
  name: string | null;
  mime: string | null;
}): Promise<string | null> {
  const mime = input.mime?.split(';')[0].trim().toLowerCase() ?? '';
  const supported = [
    'audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp4', 'audio/wav',
    'audio/webm', 'audio/flac', 'image/jpeg', 'image/png', 'image/webp',
    'image/gif', 'application/pdf', 'text/plain', 'text/csv',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ];
  if (!supported.includes(mime) || !input.path.startsWith(`${input.tenantId}/${input.conversationId}/`)) return null;

  try {
    const bridge = await resolveBridge(input.tenantId);
    if (!bridge.endpoint || !bridge.token || new URL(bridge.endpoint).protocol !== 'https:') return null;
    const { data, error } = await createAdminClient().storage.from('ecojoi-message-attachments')
      .createSignedUrl(input.path, 90);
    if (error || !data?.signedUrl) return null;

    const response = await fetch(bridge.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        event: 'ecojoi.crm.attachment.interpret',
        tenant_id: input.tenantId,
        conversation_id: input.conversationId,
        attachment: { url: data.signedUrl, mime, name: input.name }
      }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) return null;
    const { text } = await response.json();
    return typeof text === 'string' ? text.trim().slice(0, 3000) || null : null;
  } catch {
    return null;
  }
}

async function knowledgeForTenant(tenantId: string) {
  const admin = createAdminClient();
  const { data } = await admin
    .from('ai_knowledge_documents')
    .select('name,extracted_text')
    .eq('tenant_id', tenantId)
    .eq('active', true)
    .order('created_at', { ascending: false })
    .limit(20);

  return (data ?? [])
    .filter(item => item.extracted_text)
    .map(item => ({ name: item.name, text: String(item.extracted_text).slice(0, 12000) }));
}

export async function notifyAiAgent(event: AgentEvent) {
  const bridge = await resolveBridge(event.tenantId);
  if (!bridge.endpoint) {
    if (event.state === 'automatic') {
      await recordN8nExecution({
        tenantId: event.tenantId, conversationId: event.conversationId,
        eventType: event.eventName ?? 'ecojoi.crm.ai.assigned', status: 'failed',
        error: 'ai_agent_endpoint_not_configured'
      }).catch(() => {});
    }
    return { configured: false, delivered: false, source: bridge.source };
  }

  const eventName = event.eventName ?? (event.state === 'automatic' ? 'ecojoi.crm.ai.assigned' : 'ecojoi.crm.ai.released');
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim()?.replace(/\/$/, '');
  const controller = new AbortController();
  // The workflow can run attachment analysis and generate the reply before returning.
  const timeout = setTimeout(() => controller.abort(), event.sendWebhookReply ? 45_000 : 12_000);
  const started = Date.now();

  const logExecution = bridge.source === 'n8n' || event.state === 'automatic';
  if (logExecution) {
    await recordN8nExecution({
      tenantId: event.tenantId,
      workflowId: bridge.workflowId,
      conversationId: event.conversationId,
      eventType: eventName,
      status: 'started'
    }).catch(() => {});
  }

  async function recordFailure(reason: string) {
    if (!logExecution) return;
    await recordN8nExecution({
      tenantId: event.tenantId, workflowId: bridge.workflowId, conversationId: event.conversationId,
      eventType: eventName, status: 'failed', durationMs: Date.now() - started, error: reason
    }).catch(() => {});
  }

  try {
    const knowledge = await knowledgeForTenant(event.tenantId);
    const autoTriage = event.channel === 'whatsapp' && bridge.config.auto_triage_new_whatsapp === true;
    const agentConfig = autoTriage ? {
      ...bridge.config,
      rules: (bridge.config.rules ?? '') + '\nSe o cliente pedir um vendedor ou atendente, encaminhe imediatamente, mesmo com dados faltantes. Também encaminhe quando os dados necessários para a cotação estiverem completos, incluindo e-mail e endereço completo com CEP para entrega. Nesses dois casos, devolva exatamente aguardando_vendedor no campo next_action e informe que o atendimento ficará aguardando a equipe. Use esse código somente nesses casos. Continue respondendo dúvidas e fazendo uma pergunta por vez enquanto houver dados necessários e o cliente não pedir um vendedor.'
    } : bridge.config;
    const response = await fetch(bridge.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bridge.token ? { authorization: 'Bearer ' + bridge.token } : {})
      },
      body: JSON.stringify({
        event: eventName,
        tenant_id: event.tenantId,
        conversation_id: event.conversationId,
        attendance_state: event.state,
        channel: event.channel ?? null,
        contact: event.contact ?? null,
        messages: event.messages ?? [],
        agent_config: agentConfig,
        knowledge,
        reply_url: appUrl ? appUrl + '/api/ai-agent/reply' : null
      }),
      cache: 'no-store',
      signal: controller.signal
    });

    if (logExecution) {
      await recordN8nExecution({
        tenantId: event.tenantId,
        workflowId: bridge.workflowId,
        conversationId: event.conversationId,
        eventType: eventName,
        status: response.ok ? 'success' : 'failed',
        durationMs: Date.now() - started,
        error: response.ok ? null : `HTTP ${response.status}`
      }).catch(() => {});
    }

    if (event.sendWebhookReply && response.ok) {
      if (!appUrl) {
        await recordFailure('ai_agent_reply_url_not_configured');
        return { configured: true, delivered: false, source: bridge.source };
      }
      const token = process.env.N8N_WEBHOOK_TOKEN?.trim() || process.env.AI_AGENT_WEBHOOK_TOKEN?.trim();
      const reply = await response.json().catch(() => null);
      if (!token || reply?.tenant_id !== event.tenantId || reply?.conversation_id !== event.conversationId
          || typeof reply?.body !== 'string' || !reply.body.trim()) {
        await recordFailure(token ? 'ai_agent_invalid_workflow_reply' : 'ai_agent_reply_token_not_configured');
        return { configured: true, delivered: false, source: bridge.source };
      }
      const result = await fetch(appUrl + '/api/ai-agent/reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          tenant_id: event.tenantId,
          conversation_id: event.conversationId,
          body: reply.body.trim().slice(0, 4000),
          summary: typeof reply.summary === 'string' ? reply.summary.slice(0, 8000) : null,
          next_action: typeof reply.next_action === 'string' ? reply.next_action.slice(0, 2000) : null,
          handoff_to_waiting: autoTriage && reply.next_action === 'aguardando_vendedor'
        }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(12000)
      });
      if (!result.ok) await recordFailure(`ai_agent_reply_http_${result.status}`);
      return { configured: true, delivered: result.ok, source: bridge.source };
    }

    return { configured: true, delivered: response.ok, source: bridge.source };
  } catch (error) {
    await recordFailure(error instanceof Error && error.name === 'AbortError'
      ? 'ai_agent_webhook_timeout' : 'ai_agent_webhook_failed');
    return { configured: true, delivered: false, source: bridge.source };
  } finally {
    clearTimeout(timeout);
  }
}

export async function notifyAiAgentMessage(input: Omit<AgentEvent, 'state' | 'eventName'>) {
  return notifyAiAgent({
    ...input,
    state: 'automatic',
    eventName: 'ecojoi.crm.message.received'
  });
}
