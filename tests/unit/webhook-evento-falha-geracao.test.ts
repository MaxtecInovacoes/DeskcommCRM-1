import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

/**
 * O evento `site_generation_failed` vira tarefa na outbox — nunca lead.
 *
 * A rota é a mesma de captação; o que muda é a ramificação por
 * `payload.evento`, logo depois da trava de tenant e antes de qualquer
 * criação de lead. O `site_ready` (sem o campo `evento`) não passa por ela.
 */
const h = vi.hoisted(() => ({
  registrar: vi.fn(async () => undefined),
  criarLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-1" })),
  atualizarLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-1" })),
  moverLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-1" })),
  /** Respostas por tabela. Cada LEITURA desloca a primeira; a última repete. */
  leituras: new Map<string, Array<Record<string, unknown>>>(),
  inserts: [] as Array<{ tabela: string; linha: Record<string, unknown> }>,
  enfileirarItemFilaB2B: vi.fn(async () => undefined),
  encontrarContato: vi.fn(async () => ({ id: "contato-1", phone_number: "5513991159091", name: "Joana" })),
}));

/**
 * Cadeia do PostgREST que só sabe resolver na hora do `await` — o caminho que
 * a rota percorre (select/eq/eq/maybeSingle, insert, order) devolve sempre a
 * MESMA cadeia, e a resposta vem da fila `h.leituras`. O `insert` é registrado
 * e a leitura seguinte a ele devolve a linha inserida (com id).
 */
function cadeia(tabela: string): unknown {
  let inseriu: Record<string, unknown> | null = null;
  const proxima = (): Record<string, unknown> => {
    if (inseriu) {
      const linha = inseriu;
      inseriu = null;
      return { data: { id: "outbox-1", ...linha }, error: null };
    }
    const fila = h.leituras.get(tabela) ?? [];
    if (fila.length === 0) return { data: null, error: null };
    if (fila.length > 1) return fila.shift() as Record<string, unknown>;
    return fila[0] as Record<string, unknown>;
  };
  const proxy: unknown = new Proxy(() => undefined, {
    get(_alvo, prop) {
      if (prop === "then") return (ok: (v: unknown) => unknown) => ok(proxima());
      if (prop === "insert") {
        return (linha: Record<string, unknown>) => {
          h.inserts.push({ tabela, linha });
          inseriu = linha;
          return proxy;
        };
      }
      return () => proxy;
    },
  });
  return proxy;
}

const FONTE = {
  id: "fonte-1",
  name: "FraLib site handoff",
  organization_id: "org-1",
  secret_encrypted: null,
  default_pipeline_id: "pipe-1",
  default_stage_id: "stage-1",
  field_map: {},
  form_fields: [],
  redirect_to: null,
  is_active: true,
  authorize_ai_on_capture: false,
  update_existing_lead_on_capture: false,
  reuse_open_lead_on_capture: false,
  fila_b2b_tenant_id: 89,
  fila_b2b_campaign_id: null,
  fila_b2b_channel_session_id: null,
  fila_b2b_agent_id: null,
};

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: cadeia, rpc: async () => ({ data: {}, error: null }) }),
}));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/webhooks/captacao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registrarCaptacao: h.registrar,
}));
vi.mock("@/app/api/v1/leads/_handler", () => ({
  createLeadHandler: h.criarLead,
  updateLeadHandler: h.atualizarLead,
  moveLeadHandler: h.moverLead,
}));
vi.mock("@/lib/dev/kick-local-pipeline", () => ({ kickLocalPipeline: async () => undefined }));
vi.mock("@/lib/prospecting/fila-b2b-store", () => ({
  enfileirarItemFilaB2B: h.enfileirarItemFilaB2B,
}));
vi.mock("@/lib/channels/contato-por-telefone", () => ({
  encontrarContatoPorTelefoneComNome: h.encontrarContato,
}));

import { POST } from "@/app/api/v1/webhooks/in/[token]/route";

const TOKEN = "token-da-fonte-0001";

const EVENTO = {
  evento: "site_generation_failed",
  external_id: "fralib_lead_11111111-1111-4111-8111-111111111111_falha_job-1",
  tenant_id: 89,
  lead_id: "11111111-1111-4111-8111-111111111111",
  nome: "Academia Estilo do Corpo - Santos",
  telefone_tenant: "5513991159091",
  erro_tipo: "modelo_fora_do_ar",
  erro_codigo: "FRALIB_LLM_SERVER_ERROR",
  mensagem_amigavel: "O modelo estava fora do ar.",
  tentativas: 1,
  proxima_tentativa_em: "2026-12-03T18:00:00-03:00",
  credito_consumido: false,
};

async function enviar(corpo: Record<string, unknown>): Promise<Response | Error> {
  const req = new NextRequest(`http://localhost/api/v1/webhooks/in/${TOKEN}`, {
    method: "POST",
    body: JSON.stringify(corpo),
    headers: { "content-type": "application/json" },
  });
  return POST(req, { params: Promise.resolve({ token: TOKEN }) }).catch((e: Error) => e);
}

function semear() {
  h.leituras.clear();
  h.inserts.length = 0;
  h.leituras.set("webhook_sources", [{ data: FONTE, error: null }]);
  h.leituras.set("crm_leads", [{ data: null, error: null }]);
  h.leituras.set("suporte_proativo_outbox", [{ data: null, error: null }]);
  h.criarLead.mockClear();
  h.enfileirarItemFilaB2B.mockClear();
}

describe("webhook de entrada — evento site_generation_failed", () => {
  it("o evento vira tarefa na outbox e responde 200, sem criar lead", async () => {
    semear();
    const resposta = await enviar(EVENTO);
    expect(resposta).not.toBeInstanceOf(Error);
    const corpo = await (resposta as Response).json();
    expect((resposta as Response).status).toBe(200);
    expect(corpo.data).toMatchObject({ recebido: "site_generation_failed", duplicado: false });
    expect(corpo.data.outbox_id).toBe("outbox-1");
    const naOutbox = h.inserts.filter((i) => i.tabela === "suporte_proativo_outbox");
    expect(naOutbox).toHaveLength(1);
    expect(naOutbox[0]?.linha).toMatchObject({
      organization_id: "org-1",
      external_id: EVENTO.external_id,
      kind: "site_generation_failed",
      telefone_tenant: "5513991159091",
      erro_tipo: "modelo_fora_do_ar",
      status: "pending",
    });
    expect(h.criarLead).not.toHaveBeenCalled();
  });

  it("o reenvio do mesmo external_id é duplicado, sem segunda tarefa", async () => {
    semear();
    h.leituras.set("suporte_proativo_outbox", [{ data: { id: "outbox-1" }, error: null }]);
    const resposta = await enviar(EVENTO);
    expect(resposta).not.toBeInstanceOf(Error);
    const corpo = await (resposta as Response).json();
    expect((resposta as Response).status).toBe(200);
    expect(corpo.data).toMatchObject({ recebido: "site_generation_failed", duplicado: true });
    expect(h.inserts.filter((i) => i.tabela === "suporte_proativo_outbox")).toHaveLength(0);
  });

  it("fail-closed: evento de outro tenant não entra na outbox desta fonte", async () => {
    semear();
    const resposta = await enviar({ ...EVENTO, tenant_id: 90 });
    expect(resposta).not.toBeInstanceOf(Error);
    expect((resposta as Response).status).toBe(409);
    expect(h.inserts.filter((i) => i.tabela === "suporte_proativo_outbox")).toHaveLength(0);
  });

  it("fail-closed: sem telefone do tenant não há destino — 422, nada enfileirado", async () => {
    semear();
    const { telefone_tenant: _fora, ...semTelefone } = EVENTO;
    const resposta = await enviar(semTelefone);
    expect(resposta).not.toBeInstanceOf(Error);
    expect((resposta as Response).status).toBe(422);
    expect(h.inserts.filter((i) => i.tabela === "suporte_proativo_outbox")).toHaveLength(0);
  });

  it("site_ready (sem o campo evento) NÃO passa pela outbox — o fluxo atual continua", async () => {
    semear();
    const resposta = await enviar({
      external_id: "fralib_lead_11111111-1111-4111-8111-111111111111",
      // tenant_id da fonte: a trava de tenant da main (blindagem Passo 2) recusa
      // com 409 o evento sem tenant — sem ele o teste mediria a trava, não o fluxo.
      tenant_id: 89,
      nome: "Academia Estilo do Corpo - Santos",
      telefone: "5513991159091",
      site_url: "https://exemplo.test/site",
    });
    expect(resposta).not.toBeInstanceOf(Error);
    expect((resposta as Response).status).toBe(200);
    expect(h.inserts.filter((i) => i.tabela === "suporte_proativo_outbox")).toHaveLength(0);
    expect(h.criarLead).toHaveBeenCalled();
  });
});
