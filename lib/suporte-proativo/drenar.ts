/**
 * Drenador da outbox do suporte proativo: pega os avisos `pending`, chama o
 * agente de suporte para escrever a mensagem na hora e envia pelo canal 85.
 *
 * Ordem por item (fail-closed em cada degrau — nada é enviado sem passar por
 * todos eles):
 * 1. o canal de suporte está `WORKING` (lido UMA vez por rodada, da tabela —
 *    nunca do WAHA direto, mesma regra do `session-watchdog`); fora do ar,
 *    a rodada inteira espera e os itens ficam `pending`, sem gastar tentativa;
 * 2. o item é reivindicado (`pending → sending`, atômico; quem perdeu a
 *    corrida não toca no item);
 * 3. o contato do tenant é resolvido pelo `telefone_tenant` na organização
 *    DO CANAL (o suporte atende na org FraLib Atendimento, não na org do
 *    webhook); sem contato, ele é criado com o telefone como nome — o mesmo
 *    fallback que o webhook de entrada usa — porque sem contato não há
 *    conversa nem envio;
 * 4. a conversa no canal 85 é achada ou criada, e carimba
 *    `active_ai_agent_id` com o agente de suporte (é ele quem atende a
 *    resposta do tenant);
 * 5. o agente escreve a mensagem na hora (`gerarTextoDoAviso`); falha de
 *    modelo NÃO envia nada e o item volta para `pending` até 3 tentativas;
 * 6. o envio vai por `sendMessageHandler` (a porta canônica), com
 *    `actor: ai_agent` do suporte e `internalMessageId = id do item` — é o
 *    id que permite, na falha, ler a linha da mensagem e saber se ela saiu,
 *    falhou ou ficou em fila.
 *
 * Desfechos da mensagem: `sent`/`delivered`/`read` → item `sent`;
 * `failed` → tentativa contada, `pending` de novo (3ª falha → `blocked` +
 * escala para o dono via log + audit); qualquer outro status, ou um throw
 * com a linha ainda em `queued`/`sending`, → `uncertain` (o envio pode
 * ainda sair pelo redrive — reenviar seria duplicar).
 *
 * Janela: 24/7 para erro crítico (decisão do usuário, desenho §3.5). Este
 * drenador NÃO aplica a janela 8–19h da fila B2B; o cooldown é 1 mensagem
 * por tenant por sinal por 24h, aplicado no enfileiramento.
 *
 * NÃO implementado nesta entrega (documentado, não esquecido): o follow-up
 * único em 24h sem resposta do tenant. O item fica `sent` e a conversa segue
 * no agente de suporte; o follow-up entra como comportamento do drenador em
 * rodada posterior, lendo `sent_at` + a última inbound da conversa.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import { audit } from "@/lib/audit";
import { readServiceBoundarySupabase, assertServiceBoundarySupabase } from "@/lib/atendimento/origem";
import { encontrarContatoPorTelefoneComNome } from "@/lib/channels/contato-por-telefone";
import { logger } from "@/lib/logger";
import type { LlmEdgeConfig } from "@/lib/agent-engine/edge/llm/run-model-call";
import type { Message } from "@/lib/types/messaging";

import {
  CANAL_SUPORTE_ID_PREFIXO,
  LIMITE_POR_RODADA,
  MAX_TENTATIVAS_ENVIO,
  SESSAO_WAHA_SUPORTE,
} from "./constantes";
import { gerarTextoDoAviso, resolverAgenteSuporte, type ItemDaOutbox, type TextoGerado } from "./mensagem";

export type ResumoDoDreno = {
  pendentes: number;
  enviados: number;
  bloqueados: number;
  incertos: number;
  /** Itens que voltaram para `pending` para tentar de novo na próxima rodada. */
  paraTentarDeNovo: number;
  pulados: number;
  motivoDoPulo: string | null;
};

type CanalDeSuporte = { id: string; organization_id: string; status: string | null };

async function resolverCanalDeSuporte(admin: SupabaseClient): Promise<CanalDeSuporte | null> {
  const { data, error } = await admin
    .from("channel_sessions")
    .select("id, organization_id, status")
    .eq("waha_session_name", SESSAO_WAHA_SUPORTE)
    .is("archived_at", null)
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return data as CanalDeSuporte;
}

function linhaParaItem(linha: Record<string, unknown>): ItemDaOutbox {
  return {
    id: linha["id"] as string,
    organization_id: linha["organization_id"] as string,
    tenant_id: (linha["tenant_id"] as number | null) ?? null,
    external_id: linha["external_id"] as string,
    lead_id: (linha["lead_id"] as string | null) ?? null,
    lead_nome: (linha["lead_nome"] as string | null) ?? null,
    telefone_tenant: linha["telefone_tenant"] as string,
    erro_tipo: linha["erro_tipo"] as string,
    erro_codigo: (linha["erro_codigo"] as string | null) ?? null,
    mensagem_amigavel: (linha["mensagem_amigavel"] as string | null) ?? null,
    proxima_tentativa_em: (linha["proxima_tentativa_em"] as string | null) ?? null,
    status: linha["status"] as string,
    tentativas: (linha["tentativas"] as number | null) ?? 0,
    created_at: linha["created_at"] as string,
    sent_at: (linha["sent_at"] as string | null) ?? null,
  };
}

export type DepsDoDreno = {
  pool: pg.Pool;
  admin: SupabaseClient;
  llmCfg: LlmEdgeConfig;
  requestId?: string;
  limite?: number;
  /** Ponto de injeção do teste: o padrão é o agente de suporte de verdade. */
  gerarTexto?: (
    db: pg.Pool,
    llmCfg: LlmEdgeConfig,
    input: { organizacaoDoSuporteId: string; item: ItemDaOutbox },
  ) => Promise<TextoGerado>;
  /** Ponto de injeção do teste: o padrão é `sendMessageHandler`. */
  enviarMensagem?: (
    admin: SupabaseClient,
    ctx: Parameters<typeof sendMessageHandler>[1],
    input: Parameters<typeof sendMessageHandler>[2],
  ) => Promise<Message>;
  /** Ponto de injeção do teste: o padrão lê a linha da mensagem pelo id do item. */
  lerStatusMensagem?: (admin: SupabaseClient, organizationId: string, id: string) => Promise<string | null>;
};

async function statusDaMensagem(
  admin: SupabaseClient,
  organizationId: string,
  id: string,
): Promise<string | null> {
  const { data } = await admin
    .from("messages")
    .select("status")
    .eq("organization_id", organizationId)
    .eq("id", id)
    .maybeSingle();
  return (data as { status?: string | null } | null)?.status ?? null;
}

export async function drenarSuporteProativo(deps: DepsDoDreno): Promise<ResumoDoDreno> {
  const requestId = deps.requestId ?? randomUUID();
  const limite = deps.limite ?? LIMITE_POR_RODADA;
  const gerarTexto = deps.gerarTexto ?? gerarTextoDoAviso;
  const enviarMensagem = deps.enviarMensagem ?? sendMessageHandler;
  const lerStatus = deps.lerStatusMensagem ?? statusDaMensagem;
  const resumo: ResumoDoDreno = {
    pendentes: 0,
    enviados: 0,
    bloqueados: 0,
    incertos: 0,
    paraTentarDeNovo: 0,
    pulados: 0,
    motivoDoPulo: null,
  };

  const canal = await resolverCanalDeSuporte(deps.admin);
  if (!canal) {
    resumo.motivoDoPulo = "canal_suporte_nao_encontrado";
    logger.warn("[suporte-proativo] canal de suporte não encontrado — rodada pulada", { requestId });
    return resumo;
  }
  // Conferência do desenho §0: o número 85 também é o número oficial do
  // Douglas. Se a sessão do 85 não for o canal documentado, NÃO enviar —
  // o aviso sairia pela sessão errada.
  if (!canal.id.startsWith(CANAL_SUPORTE_ID_PREFIXO)) {
    resumo.motivoDoPulo = "canal_suporte_divergente";
    logger.error("[suporte-proativo] canal da sessão do 85 diverge do documentado — rodada pulada", {
      requestId,
      canal_id: canal.id,
    });
    return resumo;
  }
  if (canal.status !== "WORKING") {
    resumo.motivoDoPulo = "canal_suporte_sem_working";
    logger.warn("[suporte-proativo] canal de suporte fora de WORKING — rodada pulada", {
      requestId,
      status: canal.status,
    });
    return resumo;
  }
  const organizacaoDoSuporteId = canal.organization_id;

  const { rows } = await deps.pool.query(
    `select * from public.suporte_proativo_outbox
      where status = 'pending'
      order by created_at asc
      limit $1`,
    [limite],
  );
  const pendentes = (rows as Record<string, unknown>[]).map(linhaParaItem);
  resumo.pendentes = pendentes.length;

  for (const item of pendentes) {
    try {
      await processarItem(deps, {
        item,
        organizacaoDoSuporteId,
        canalId: canal.id,
        requestId,
        gerarTexto,
        enviarMensagem,
        lerStatus,
        resumo,
      });
    } catch (err) {
      // Um item problemático não derruba a rodada: os outros ainda precisam
      // ser avisados, e é justamente numa rodada assim que algum pode estar
      // esperando há mais tempo.
      logger.error("[suporte-proativo] item falhou sem desfecho", {
        outbox_id: item.id,
        request_id: requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      // Rede de segurança: um throw DEPOIS da reivindicação deixaria o item
      // preso em `sending` para sempre. Só o que ainda está `sending` volta —
      // `sent`/`blocked`/`uncertain` não são tocados. O reenvio é seguro:
      // o `internalMessageId` (= id do item) faz o `sendMessageHandler`
      // devolver a mensagem já enviada em vez de duplicá-la.
      await deps.pool
        .query(
          `update public.suporte_proativo_outbox
              set status = 'pending', last_error = 'erro_inesperado', updated_at = now()
            where id = $1 and status = 'sending'`,
          [item.id],
        )
        .catch(() => {});
      resumo.paraTentarDeNovo += 1;
    }
  }
  return resumo;
}

async function processarItem(
  deps: DepsDoDreno,
  ctx: {
    item: ItemDaOutbox;
    organizacaoDoSuporteId: string;
    canalId: string;
    requestId: string;
    gerarTexto: NonNullable<DepsDoDreno["gerarTexto"]>;
    enviarMensagem: NonNullable<DepsDoDreno["enviarMensagem"]>;
    lerStatus: NonNullable<DepsDoDreno["lerStatusMensagem"]>;
    resumo: ResumoDoDreno;
  },
): Promise<void> {
  const { item, organizacaoDoSuporteId, canalId, requestId, resumo } = ctx;

  // Reivindicação atômica: só quem virou `sending` trabalha no item.
  const reivindicado = await deps.pool.query(
    `update public.suporte_proativo_outbox
        set status = 'sending', tentativas = tentativas + 1, updated_at = now()
      where id = $1 and status = 'pending'
      returning *`,
    [item.id],
  );
  const linha = (reivindicado.rows as Record<string, unknown>[])[0];
  if (!linha) {
    resumo.pulados += 1;
    return;
  }
  const atual = linhaParaItem(linha);

  const voltarParaPending = async (erro: string): Promise<void> => {
    if (atual.tentativas >= MAX_TENTATIVAS_ENVIO) {
      await deps.pool.query(
        `update public.suporte_proativo_outbox
            set status = 'blocked', last_error = $2, updated_at = now()
          where id = $1`,
        [atual.id, erro],
      );
      resumo.bloqueados += 1;
      logger.error("[suporte-proativo] item bloqueado após 3 tentativas — escala para o dono", {
        outbox_id: atual.id,
        organization_id: atual.organization_id,
        tenant_id: atual.tenant_id,
        erro_tipo: atual.erro_tipo,
        request_id: requestId,
        last_error: erro,
      });
      await audit({
        action: "suporte_proativo.bloqueado",
        organizationId: atual.organization_id,
        resourceType: "suporte_proativo_outbox",
        resourceId: atual.id,
        requestId,
        metadata: { erro_tipo: atual.erro_tipo, tentativas: atual.tentativas, last_error: erro },
      }).catch(() => {});
      return;
    }
    await deps.pool.query(
      `update public.suporte_proativo_outbox
          set status = 'pending', last_error = $2, updated_at = now()
        where id = $1`,
      [atual.id, erro],
    );
    resumo.paraTentarDeNovo += 1;
  };

  const marcarIncerto = async (erro: string): Promise<void> => {
    await deps.pool.query(
      `update public.suporte_proativo_outbox
          set status = 'uncertain', last_error = $2, updated_at = now()
        where id = $1`,
      [atual.id, erro],
    );
    resumo.incertos += 1;
    logger.warn("[suporte-proativo] envio incerto — a mensagem pode já ter saído, sem reenvio automático", {
      outbox_id: atual.id,
      request_id: requestId,
      last_error: erro,
    });
  };

  // Contato do tenant na organização do canal de suporte.
  let contactId: string;
  const achado = await encontrarContatoPorTelefoneComNome(deps.admin, organizacaoDoSuporteId, atual.telefone_tenant);
  if (achado) {
    contactId = achado.id as string;
  } else {
    const { data: criado, error: erroCriacao } = await deps.admin
      .from("contacts")
      .insert({
        organization_id: organizacaoDoSuporteId,
        name: atual.telefone_tenant,
        phone_number: atual.telefone_tenant,
        source: "suporte_proativo",
        source_metadata: { origem: "site_generation_failed", outbox_id: atual.id },
      })
      .select("id")
      .maybeSingle();
    if (erroCriacao) {
      if (erroCriacao.code === "23505") {
        const reencontrado = await encontrarContatoPorTelefoneComNome(
          deps.admin,
          organizacaoDoSuporteId,
          atual.telefone_tenant,
        );
        if (!reencontrado) {
          await voltarParaPending("contato_tenant_nao_resolvido");
          return;
        }
        contactId = reencontrado.id as string;
      } else {
        await voltarParaPending(`criacao_contato_falhou:${erroCriacao.message}`);
        return;
      }
    } else if (!criado) {
      await voltarParaPending("criacao_contato_sem_retorno");
      return;
    } else {
      contactId = (criado as { id: string }).id;
    }
  }

  // Conversa no canal 85, com o agente de suporte atendendo a resposta.
  const { data: conversaExistente } = await deps.admin
    .from("conversations")
    .select("id")
    .eq("organization_id", organizacaoDoSuporteId)
    .eq("contact_id", contactId)
    .eq("channel_session_id", canalId)
    .limit(1)
    .maybeSingle();
  let conversationId = (conversaExistente as { id?: string } | null)?.id ?? null;
  if (!conversationId) {
    const { data: conversaNova } = await deps.admin
      .from("conversations")
      .insert({
        organization_id: organizacaoDoSuporteId,
        contact_id: contactId,
        channel_session_id: canalId,
        status: "open",
      })
      .select("id")
      .single();
    conversationId = (conversaNova as { id?: string } | null)?.id ?? null;
  }
  if (!conversationId) {
    await voltarParaPending("conversa_nao_criada");
    return;
  }
  // O agente é resolvido ANTES de carimbar a conversa: sem agente publicado
  // não há quem atenda a resposta, e carimbar `null` apagaria o atendente
  // atual da conversa.
  const agenteId = await resolverAgenteSuporte(deps.pool, organizacaoDoSuporteId);
  if (!agenteId) {
    await voltarParaPending("sem_agente_publicado");
    return;
  }
  await deps.admin
    .from("conversations")
    .update({ active_ai_agent_id: agenteId })
    .eq("id", conversationId)
    .eq("organization_id", organizacaoDoSuporteId);

  // O agente escreve na hora; falha de modelo NÃO envia nada.
  const gerado = await ctx.gerarTexto(deps.pool, deps.llmCfg, {
    organizacaoDoSuporteId,
    item: atual,
  });
  if (!gerado.ok) {
    await voltarParaPending(`${gerado.reason}${gerado.detalhe ? `:${gerado.detalhe}` : ""}`);
    return;
  }

  const boundary = await readServiceBoundarySupabase(deps.admin, organizacaoDoSuporteId, conversationId).catch(
    () => null,
  );
  if (boundary) await assertServiceBoundarySupabase(deps.admin, boundary);

  let mensagem: Message;
  try {
    mensagem = await ctx.enviarMensagem(
      deps.admin,
      {
        organization_id: organizacaoDoSuporteId,
        actor: { type: "ai_agent", id: agenteId, role: "ai_operator" },
        requestId,
        serviceBoundary: boundary ?? undefined,
        internalMessageId: atual.id,
      },
      { conversation_id: conversationId, type: "text", body: gerado.texto },
    );
  } catch (err) {
    // O throw pode ter chegado DEPOIS do envio: a linha da mensagem diz o
    // desfecho real — é ela que decide entre falha (tenta de novo) e incerto.
    const statusReal = await ctx.lerStatus(deps.admin, organizacaoDoSuporteId, atual.id).catch(() => null);
    if (statusReal === "sent" || statusReal === "delivered" || statusReal === "read") {
      await marcarEnviado(deps, atual, resumo);
      return;
    }
    if (statusReal === "queued" || statusReal === "sending") {
      await marcarIncerto(`envio_lancou_com_mensagem_${statusReal}`);
      return;
    }
    await voltarParaPending(
      `envio_falhou:${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  if (mensagem.status === "sent" || mensagem.status === "delivered" || mensagem.status === "read") {
    await marcarEnviado(deps, atual, resumo);
    return;
  }
  if (mensagem.status === "failed") {
    await voltarParaPending(`mensagem_failed:${mensagem.error_message ?? mensagem.error_code ?? "sem_detalhe"}`);
    return;
  }
  await marcarIncerto(`status_da_mensagem=${mensagem.status}`);
}

async function marcarEnviado(deps: DepsDoDreno, item: ItemDaOutbox, resumo: ResumoDoDreno): Promise<void> {
  await deps.pool.query(
    `update public.suporte_proativo_outbox
        set status = 'sent', sent_at = now(), updated_at = now()
      where id = $1`,
    [item.id],
  );
  resumo.enviados += 1;
  logger.info("[suporte-proativo] aviso de erro de geração enviado", {
    outbox_id: item.id,
    organization_id: item.organization_id,
    tenant_id: item.tenant_id,
    erro_tipo: item.erro_tipo,
  });
}
