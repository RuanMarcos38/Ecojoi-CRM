alter table public.messages add column if not exists sent_by_ai boolean not null default false;
