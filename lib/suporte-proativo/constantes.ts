/**
 * Constantes do suporte proativo (aviso de erro de geração de site).
 *
 * A identidade do suporte vem do desenho (`suporte-proativo-desenho.md` §0):
 * agente de suporte 3737aff9 (clone Support, org FraLib Atendimento) e número
 * 85, canal d5254b71, sessão WAHA
 * `org_564954c8_e738ab43ae5f4e139cc538a72501bd6a`.
 *
 * ⚠️ Os UUIDs COMPLETOS do agente e do canal NÃO estão neste repositório
 * (só os 8 primeiros caracteres, medidos no desenho) — nenhum id foi
 * completado com zeros nem inventado aqui. A resolução é por chaves que
 * existem de verdade no banco:
 * - canal: `channel_sessions.waha_session_name` (valor completo conhecido)
 *   com conferência do prefixo do id (`d5254b71`); divergiu, não envia;
 * - agente: prefixo do id (`3737aff9-`) dentro da organização do canal, com
 *   exatamente um resultado; sem ele, não envia.
 * A ORGANIZAÇÃO do suporte também não é fixada: o drenador lê a organização
 * dona do canal em `channel_sessions` — se o canal mudar de organização, a
 * conversa do tenant segue o canal, não um id fixo.
 * Confirmar os UUIDs completos no banco antes do deploy (ver corpo da PR).
 */
export const AGENTE_SUPORTE_ID_PREFIXO = "3737aff9";

/** Sessão WAHA do número de suporte (85) — chave de resolução do canal. */
export const SESSAO_WAHA_SUPORTE = "org_564954c8_e738ab43ae5f4e139cc538a72501bd6a";

/** Prefixo do id do canal do suporte (85) em `channel_sessions` — conferência, não chave. */
export const CANAL_SUPORTE_ID_PREFIXO = "d5254b71";

/** Teto de tentativas de envio por item da outbox antes de virar `blocked`. */
export const MAX_TENTATIVAS_ENVIO = 3;

/** Cooldown: 1 aviso por lead+erro a cada 24h (desenho §1.3 / §2.2). */
export const COOLDOWN_POR_LEAD_ERRO_HORAS = 24;

/** Quantos itens `pending` o drenador pega por rodada (cadência de 5 min). */
export const LIMITE_POR_RODADA = 10;

/** Janela do suporte proativo para erro crítico: 24/7 (decisão do usuário, desenho §3.5). */
export const JANELA_SUPORTE_PROATIVO = "24/7" as const;
