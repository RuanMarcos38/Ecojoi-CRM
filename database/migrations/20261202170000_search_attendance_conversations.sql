create or replace function public.search_attendance_conversations(p_tenant uuid, p_term text, p_assignee uuid default null)
returns table (id uuid)
language sql stable security invoker set search_path = ''
as $$
  with term as (
    select lower(translate(trim(p_term), 'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'aaaaaeeeeiiiiooooouuuucAAAAAEEEEIIIIOOOOOUUUUC')) as name,
      regexp_replace(p_term, '[^0-9]', '', 'g') as digits
  )
  select v.id
  from public.conversations v
  join public.contacts c on c.id = v.contact_id and c.tenant_id = v.tenant_id
  cross join term
  where v.tenant_id = p_tenant
    and (p_assignee is null or v.assigned_to = p_assignee or
      (v.assigned_to is null and v.status <> 'closed' and v.attendance_state in ('waiting', 'automatic')))
    and length(term.name) between 2 and 120
    and (
      strpos(lower(translate(c.name, 'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'aaaaaeeeeiiiiooooouuuucAAAAAEEEEIIIIOOOOOUUUUC')), term.name) > 0
      or strpos(lower(c.email), term.name) > 0
      or (p_term ~ '^[+0-9 ().-]+$' and length(term.digits) >= 3 and
        strpos(regexp_replace(c.phone, '[^0-9]', '', 'g'), term.digits) > 0)
    )
  order by v.updated_at desc, v.id
  limit 100;
$$;
revoke execute on function public.search_attendance_conversations(uuid, text, uuid) from public, anon;
grant execute on function public.search_attendance_conversations(uuid, text, uuid) to authenticated;
