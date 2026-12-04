/**
 * suporte-proativo — o drenador da outbox do suporte proativo.
 *
 * A cada 5 min, pega os avisos `pending` de erro de geração de site, chama o
 * agente de suporte (3737aff9) para escrever a mensagem na hora e envia pelo
 * canal 85. A lógica vive em `lib/suporte-proativo/drenar.ts`; esta rota só
 * autoriza, monta as dependências reais e responde o resumo.
 *
 * Auth: Bearer INTERNAL_CRON_SECRET|INTERNAL_SECRET (fail-closed), como os
 * demais crons. Janela 24/7 para erro crítico (decisão do usuário, desenho
 * §3.5): NÃO há portão de janela aqui, e NÃO há portão de piso ocioso — a
 * cadência desta rota JÁ é 5 min, e o drenador faz uma única consulta
 * indexada por rodada; acrescentar um sinal ao retrato de `piso-ocioso.ts`
 * (SQL compartilhado + invariante do retrato) não economizaria nada, só
 * alargaria a superfície do portão.
 *
 * NOTA DE DEPLOY: o agendamento vive no serviço `scheduler` do
 * `docker-compose.prod.yml` — a linha está em
 * `docker/scheduler/entrypoint.sh`, sem a qual esta rota nunca roda sozinha
 * (`tests/unit/cron-routes-scheduled.test.ts` reprova rota sem agendamento).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { loadEnv } from "@/lib/agent-engine/env";
import { llmEdgeConfigFromEnv } from "@/lib/agent-engine/edge/llm/credentials";
import { logger } from "@/lib/logger";
import { drenarSuporteProativo } from "@/lib/suporte-proativo/drenar";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }
  try {
    const resumo = await drenarSuporteProativo({
      pool: getRequestPool(),
      admin: createAdminClient(),
      llmCfg: llmEdgeConfigFromEnv(loadEnv()),
      requestId,
    });
    return ok(resumo, { requestId });
  } catch (err) {
    const detalhe = err instanceof Error ? err.message : String(err);
    logger.error("[suporte-proativo.cron] dreno lançou", { error: detalhe, requestId });
    return fail("internal_error", detalhe, 500, { requestId });
  }
}

export const GET = handle;
export const POST = handle;
