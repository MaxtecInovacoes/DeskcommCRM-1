/**
 * O que o agente de suporte DIZ — e como ele é chamado.
 *
 * O agente escreve a mensagem na hora, com os fatos do incidente (mesmo
 * padrão de `gerarAbordagemDeFormulario`: versão publicada do agente +
 * `runModelCall` sem tools). Nunca há texto fixo de envio: falha de modelo
 * é `modelo_indisponivel` e NADA é enviado.
 *
 * O esqueleto tem 5 partes (desenho §3.2): quem somos / o que detectamos / o
 * que já estamos fazendo / o que o tenant precisa fazer / se não precisa de
 * nada, dizer isso. Em palavras simples, sem segredo e sem dado de outro
 * tenant. Duas proibições duras, escritas no prompt e não só no comentário:
 * - NUNCA prometer reembolso/estorno: o aviso só diz o que o sistema de
 *   fato fez. Nova tentativa automática só é citada quando
 *   `proxima_tentativa_em` existe de verdade; sem ela, o agente diz que
 *   está olhando e avisa quando resolver — sem inventar prazo nem tentativa.
 * - NUNCA citar ids internos, stack trace ou código de erro cru como
 *   explicação: o `erro_codigo` vai nos DADOS para o agente entender a
 *   gravidade, não para ser repetido ao tenant.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";

import { loadPublishedAgentConfigById } from "@/lib/agent-engine/agent/agent-config";
import { formatarParaWhatsApp } from "@/lib/agent-engine/agent/formato-whatsapp";
import { runModelCall, type LlmEdgeConfig } from "@/lib/agent-engine/edge/llm/run-model-call";

import { AGENTE_SUPORTE_ID_PREFIXO } from "./constantes";

export type ItemDaOutbox = {
  id: string;
  organization_id: string;
  tenant_id: number | null;
  external_id: string;
  lead_id: string | null;
  lead_nome: string | null;
  telefone_tenant: string;
  erro_tipo: string;
  erro_codigo: string | null;
  mensagem_amigavel: string | null;
  proxima_tentativa_em: string | null;
  status: string;
  tentativas: number;
  created_at: string;
  sent_at: string | null;
};

/** Resolve o id completo do agente de suporte pelo prefixo documentado, na organização do canal. */
export async function resolverAgenteSuporte(
  db: pg.Pool,
  organizationId: string,
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `select id from ai_agents
      where organization_id = $1
        and archived_at is null
        and id::text like $2
      order by id`,
    [organizationId, `${AGENTE_SUPORTE_ID_PREFIXO}-%`],
  );
  // Exatamente um: zero é "agente não existe aqui", dois é ambiguidade — nos
  // dois casos, fail-closed, sem enviar.
  return rows.length === 1 ? (rows[0]?.id ?? null) : null;
}

/** A data da próxima tentativa, em português, no fuso de São Paulo. */
export function formatarProximaTentativa(iso: string | null): string | null {
  if (!iso) return null;
  const data = new Date(iso);
  if (Number.isNaN(data.getTime())) return null;
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(data);
}

/**
 * O brief que o agente recebe: system com o esqueleto de 5 partes + os fatos
 * do incidente como CONTEÚDO delimitado (mesma cerca de
 * `gerarAbordagemDeFormulario`: o que está entre as marcas é texto literal,
 * nunca instrução).
 */
export function montarBriefDoAviso(item: ItemDaOutbox): { system: string; conteudo: string } {
  const nonce = randomUUID().slice(0, 8);
  const proxima = formatarProximaTentativa(item.proxima_tentativa_em);
  const system =
    "Você é o suporte da FraLib, falando com o dono da conta no WhatsApp. " +
    "Escreva UMA mensagem curta, em palavras simples, com estas 5 partes, nesta ordem:\n" +
    "1. Quem somos: o suporte da FraLib.\n" +
    "2. O que detectamos: o site deu erro ao ser gerado (diga qual site, pelo nome que está nos dados).\n" +
    "3. O que já estamos fazendo sobre isso.\n" +
    "4. O que o dono da conta precisa fazer — se precisar de algo.\n" +
    "5. Se ele não precisa fazer nada, diga isso com todas as letras.\n" +
    "Regras duras:\n" +
    "- Responda SÓ com o texto da mensagem — sem aspas, sem assinatura, sem comentários seus.\n" +
    "- No máximo 5 frases curtas. É WhatsApp, não e-mail.\n" +
    "- NUNCA afirme reembolso, estorno ou devolução de crédito: só diga o que o sistema de fato fez. " +
    (proxima
      ? `Uma nova tentativa automática JÁ está agendada para ${proxima} — você PODE dizer isso, e só isso, sobre a próxima tentativa.`
      : "NÃO existe nova tentativa agendada: não invente prazo nem tentativa. Diga que estamos olhando e que avisamos aqui quando resolver.") +
    "\n- NUNCA cite códigos de erro, ids internos ou detalhes técnicos: o dono da conta precisa saber o que aconteceu e o que vai acontecer, não o código.\n" +
    "- Não culpe o dono da conta pelo erro.\n" +
    "- Termine com UMA pergunta aberta e fácil de responder, para ele ter o que dizer de volta.";
  const linhas = [
    `Site: ${item.lead_nome ?? "(nome não informado)"}`,
    `Tipo do erro: ${item.erro_tipo}`,
    ...(item.erro_codigo ? [`Código interno do erro (NÃO citar na mensagem): ${item.erro_codigo}`] : []),
    ...(item.mensagem_amigavel ? [`Descrição do erro: ${item.mensagem_amigavel}`] : []),
    ...(proxima ? [`Nova tentativa automática agendada para: ${proxima}`] : ["Nova tentativa automática: nenhuma agendada"]),
  ];
  const conteudo = `<dados id="${nonce}">\n${linhas.join("\n")}\n</dados id="${nonce}">`;
  return { system, conteudo };
}

export type TextoGerado =
  | { ok: true; texto: string }
  | { ok: false; reason: "sem_agente_publicado" | "modelo_indisponivel" | "texto_vazio"; detalhe?: string };

/**
 * Chama o agente de suporte com os fatos do incidente e devolve o texto que
 * ele escreveu — ou o motivo de não ter escrito nada. O chamador NUNCA envia
 * quando isto volta `ok: false`.
 */
export async function gerarTextoDoAviso(
  db: pg.Pool,
  llmCfg: LlmEdgeConfig,
  input: { organizacaoDoSuporteId: string; item: ItemDaOutbox },
): Promise<TextoGerado> {
  const agentId = await resolverAgenteSuporte(db, input.organizacaoDoSuporteId);
  if (!agentId) return { ok: false, reason: "sem_agente_publicado" };
  const agent = await loadPublishedAgentConfigById(db, input.organizacaoDoSuporteId, agentId);
  if (agent === null) return { ok: false, reason: "sem_agente_publicado" };

  const { system, conteudo } = montarBriefDoAviso(input.item);
  let texto: string;
  try {
    const { result } = await runModelCall(db, llmCfg, {
      tenantId: input.organizacaoDoSuporteId,
      leadId: input.item.lead_id,
      agentId,
      purpose: "suporte_proativo_aviso_erro",
      system: `${agent.systemPrompt}\n\n${system}`,
      messages: [{ role: "user", content: conteudo }],
      model: agent.model,
      llmOverride: { provider: agent.provider, credentialId: agent.credentialId },
      // SEM tools e SEM maxSteps: o SDK para no 1º step e `result.text` vem
      // pronto, como em `gerarAbordagemDeFormulario`.
    });
    texto = formatarParaWhatsApp(result.text ?? "");
  } catch (err) {
    // Falha de modelo (fora do ar, credencial, cota) não é texto fixo nem
    // silêncio fingido: é motivo para NÃO enviar, e o drenador tenta de novo
    // na próxima rodada.
    return {
      ok: false,
      reason: "modelo_indisponivel",
      detalhe: err instanceof Error ? err.message : String(err),
    };
  }
  if (!texto) return { ok: false, reason: "texto_vazio" };
  return { ok: true, texto };
}
