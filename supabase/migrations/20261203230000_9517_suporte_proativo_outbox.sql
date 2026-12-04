-- manifest: outbox do suporte proativo — o aviso de erro de geração de site ao tenant (evento site_generation_failed da FraLib) vira tarefa pendente aqui, e o drenador (cron suporte-proativo) chama o agente de suporte 3737aff9 para escrever e enviar pelo 85
-- =============================================================================
-- Migration 9517: Outbox do suporte proativo (aviso de erro de geração)
-- =============================================================================
--
-- Tabela SÓ DO SERVIDOR (mesmo padrão de prospecting_settings /
-- prospecting_campaigns): RLS ligada, NENHUMA policy, REVOKE de anon,
-- authenticated e public, GRANT dos quatro verbos só ao service_role. O
-- webhook de entrada e o drenador escrevem/lêem por service role; nenhum
-- papel de navegador alcança a linha nem da própria organização.
-- Dedup em duas camadas: (1) o índice único (organization_id, external_id)
-- barra o reenvio exato do mesmo evento (o external_id da FraLib já carrega
-- lead + job); (2) o enfileirador recusa 1 item por lead+erro a cada 24h
-- (cooldown do suporte proativo), conferido em código antes do INSERT.
-- `lead_id` é o uuid da FraLib e NÃO tem FK para crm_leads: o lead pode nem
-- existir no Deskcomm (o evento chega antes/depois do site_ready, ou nunca).
-- `tenant_id` é o número inteiro da FraLib (ex.: 89), só para observabilidade;
-- o escopo de tenant é `organization_id`, como no resto do produto.
-- `telefone_tenant` é o destino do aviso: o drenador resolve o contato do
-- tenant por ele na organização do canal de suporte (85), nunca pelo lead.
-- `tentativas` conta TENTATIVAS DE ENVIO (geração da mensagem + envio);
-- falha de modelo NÃO envia nada e volta para pending até 3 tentativas.
-- `uncertain` = o envio foi aceito pelo transporte sem confirmação de
-- entrega (status da mensagem fora de sent/failed); `blocked` = 3 falhas.

create table if not exists public.suporte_proativo_outbox (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  tenant_id integer,
  external_id text not null,
  kind text not null default 'site_generation_failed' check (kind = 'site_generation_failed'),
  lead_id uuid,
  lead_nome text,
  telefone_tenant text not null,
  erro_tipo text not null,
  erro_codigo text,
  mensagem_amigavel text,
  proxima_tentativa_em timestamptz,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'blocked', 'uncertain')),
  tentativas integer not null default 0 check (tentativas >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz
);

create unique index if not exists uniq_suporte_proativo_outbox_org_external
  on public.suporte_proativo_outbox (organization_id, external_id);

create index if not exists idx_suporte_proativo_outbox_dreno
  on public.suporte_proativo_outbox (organization_id, status, created_at);

create index if not exists idx_suporte_proativo_outbox_cooldown
  on public.suporte_proativo_outbox (organization_id, lead_id, erro_tipo, created_at);

alter table public.suporte_proativo_outbox enable row level security;

revoke all on public.suporte_proativo_outbox from anon, authenticated, public;
grant select, insert, update, delete on public.suporte_proativo_outbox to service_role;
