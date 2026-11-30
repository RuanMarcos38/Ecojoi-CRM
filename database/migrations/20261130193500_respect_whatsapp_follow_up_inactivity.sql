CREATE OR REPLACE FUNCTION public.run_pipeline_message_automations()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$ declare r record; v_conversation_id uuid; v_message_id uuid; v_body text; v_status text; v_count integer := 0; begin for r in select rule.id as rule_id,rule.tenant_id,rule.channel,rule.message_template,deal.id as deal_id,deal.title as deal_title,deal.stage_changed_at,deal.contact_id,contact.name as contact_name from public.pipeline_message_rules rule join public.deals deal on deal.tenant_id=rule.tenant_id and deal.stage=rule.stage join public.contacts contact on contact.id=deal.contact_id and contact.tenant_id=deal.tenant_id where rule.enabled=true and deal.contact_id is not null and deal.stage_changed_at + make_interval(mins=>rule.wait_minutes) <= now() and (rule.channel <> 'whatsapp' or not exists (
  select 1 from public.conversations recent
  where recent.tenant_id = deal.tenant_id
    and recent.contact_id = deal.contact_id
    and recent.channel = 'whatsapp'
    and greatest(recent.last_inbound_at, recent.last_outbound_at) >= least(
      now() - make_interval(mins => rule.wait_minutes),
      date_trunc('day', now(), 'America/Sao_Paulo')
    )
)) and not exists (select 1 from public.pipeline_automation_runs run where run.rule_id=rule.id and run.deal_id=deal.id and run.stage_changed_at=deal.stage_changed_at) loop begin select c.id into v_conversation_id from public.conversations c where c.tenant_id=r.tenant_id and c.contact_id=r.contact_id and c.status <> 'closed' and (r.channel='internal' or c.channel=r.channel) order by c.updated_at desc limit 1; if v_conversation_id is null then insert into public.conversations(tenant_id,contact_id,channel,status,attendance_state,attendance_changed_at) values(r.tenant_id,r.contact_id,r.channel,'open','automatic',now()) returning id into v_conversation_id; end if; v_body := replace(replace(replace(r.message_template,'{{nome}}',coalesce(r.contact_name,'')),'{{oportunidade}}',coalesce(r.deal_title,'')),'{{etapa}}',coalesce((select stage from public.deals where id=r.deal_id),'')); v_status := case when r.channel='internal' then 'sent' else 'queued' end; insert into public.messages(tenant_id,conversation_id,direction,body,status,message_type) values(r.tenant_id,v_conversation_id,'outbound',v_body,v_status,'text') returning id into v_message_id; update public.conversations set updated_at=now() where id=v_conversation_id and tenant_id=r.tenant_id; insert into public.pipeline_automation_runs(tenant_id,rule_id,deal_id,stage_changed_at,message_id,status) values(r.tenant_id,r.rule_id,r.deal_id,r.stage_changed_at,v_message_id,case when r.channel='internal' then 'processed' else 'queued' end); v_count := v_count + 1; exception when others then insert into public.pipeline_automation_runs(tenant_id,rule_id,deal_id,stage_changed_at,status,error) values(r.tenant_id,r.rule_id,r.deal_id,r.stage_changed_at,'failed',left(sqlerrm,1000)) on conflict(rule_id,deal_id,stage_changed_at) do nothing; end; end loop; return v_count; end; $function$;
update public.pipeline_message_rules
set wait_minutes = 4320, updated_at = now()
where channel = 'whatsapp' and stage = 'new'
  and name = 'Follow-up 2 — 3 dias' and wait_minutes = 2880;
