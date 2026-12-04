import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { drenarSuporteProativo, type DepsDoDreno, type ResumoDoDreno } from "./drenar";
import type { Message } from "@/lib/types/messaging";

const h = vi.hoisted(() => ({
  encontrar: vi.fn(async () => null as { id: string; phone_number: string | null; name: string | null } | null),
  audit: vi.fn(async () => undefined),
}));

vi.mock("@/lib/channels/contato-por-telefone", () => ({
  encontrarContatoPorTelefoneComNome: h.encontrar,
}));
vi.mock("@/lib/atendimento/origem", () => ({
  readServiceBoundarySupabase: async () => null,
  assertServiceBoundarySupabase: async () => undefined,
}));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));

const AGENTE_ID = "3737aff9-aaaa-4000-8000-000000000001";
const CANAL_ID = "d5254b71-aaaa-4000-8000-000000000001";
const ORG_SUPORTE = "org-suporte-1";

type Linha = Record<string, unknown>;

function itemBase(overrides: Partial<Linha> = {}): Linha {
  return {
    id: "outbox-1",
    organization_id: "org-tenant-1",
    tenant_id: 89,
    external_id: "fralib_lead_x_falha_j1",
    lead_id: "lead-1",
    lead_nome: "Academia Estilo do Corpo - Santos",
    telefone_tenant: "5513991159091",
    erro_tipo: "modelo_fora_do_ar",
    erro_codigo: "FRALIB_LLM_SERVER_ERROR",
    mensagem_amigavel: "O modelo estava fora do ar.",
    proxima_tentativa_em: "2026-12-03T18:00:00-03:00",
    status: "pending",
    tentativas: 0,
    last_error: null,
    created_at: "2026-12-03T20:00:00.000Z",
    updated_at: "2026-12-03T20:00:00.000Z",
    sent_at: null,
    ...overrides,
  };
}

/** Pool falso: a outbox vive num mapa; o agente resolve pelo prefixo. */
function poolFalso(itens: Linha[], agente: string | null) {
  const mapa = new Map(itens.map((i) => [i["id"] as string, { ...i }]));
  const query = vi.fn(async (texto: string, params: unknown[] = []) => {
    if (texto.includes("from ai_agents")) {
      return { rows: agente ? [{ id: agente }] : [] };
    }
    if (texto.includes("where status = 'pending'")) {
      return { rows: [...mapa.values()].filter((i) => i["status"] === "pending") };
    }
    if (texto.includes("set status = 'sending'")) {
      const alvo = mapa.get(params[0] as string);
      if (!alvo || alvo["status"] !== "pending") return { rows: [] };
      alvo["status"] = "sending";
      alvo["tentativas"] = (alvo["tentativas"] as number) + 1;
      return { rows: [{ ...alvo }] };
    }
    const match = /set status = '(\w+)'/.exec(texto);
    if (match) {
      const alvo = mapa.get(params[0] as string);
      if (alvo) {
        alvo["status"] = match[1];
        if (match[1] === "sent") alvo["sent_at"] = "2026-12-03T20:05:00.000Z";
        if (params[1] !== undefined) alvo["last_error"] = params[1];
      }
      return { rows: [] };
    }
    throw new Error(`query não prevista no fake: ${texto.slice(0, 80)}`);
  });
  return { pool: { query } as unknown as pg.Pool, mapa };
}

/** Admin falso: canal, contatos e conversas com respostas fixas + registro. */
function adminFalso(cfg: {
  canal: { id: string; organization_id: string; status: string | null } | null;
  conversaExistente: { id: string } | null;
}) {
  const updatesConversas: Array<Record<string, unknown>> = [];
  const insertsContatos: Array<Record<string, unknown>> = [];
  const from = (tabela: string) => {
    let inseriu = false;
    const builder: Record<string, unknown> = {};
    const cadeia = () => builder;
    builder["select"] = cadeia;
    builder["eq"] = cadeia;
    builder["is"] = cadeia;
    builder["limit"] = cadeia;
    builder["insert"] = (linha: Record<string, unknown>) => {
      if (tabela === "contacts") insertsContatos.push(linha);
      inseriu = true;
      return builder;
    };
    builder["update"] = (linha: Record<string, unknown>) => {
      if (tabela === "conversations") updatesConversas.push(linha);
      return builder;
    };
    builder["maybeSingle"] = async () => {
      if (tabela === "channel_sessions") return { data: cfg.canal, error: null };
      if (tabela === "conversations") return { data: cfg.conversaExistente, error: null };
      if (tabela === "contacts" && inseriu) return { data: { id: "contato-novo" }, error: null };
      return { data: null, error: null };
    };
    builder["single"] = async () => {
      if (tabela === "contacts") return { data: { id: "contato-novo" }, error: null };
      if (tabela === "conversations") return { data: { id: "conv-1" }, error: null };
      return { data: null, error: null };
    };
    // `await` direto no builder (update sem select).
    builder["then"] = (ok: (v: unknown) => unknown) => ok({ data: null, error: null });
    return builder;
  };
  return { admin: { from } as unknown as SupabaseClient, updatesConversas, insertsContatos };
}

function mensagemFake(status: string): Message {
  return {
    id: "outbox-1",
    organization_id: ORG_SUPORTE,
    conversation_id: "conv-1",
    channel_session_id: CANAL_ID,
    contact_id: "contato-novo",
    external_id: "3EB0",
    type: "text",
    direction: "outbound",
    status,
    ack: 0,
    error_code: status === "failed" ? "send_failed" : null,
    error_message: status === "failed" ? "falhou no canal" : null,
    body: "Oi, aqui é o suporte da FraLib.",
    media_url: null,
    media_mime: null,
    media_size_bytes: null,
    media_storage_path: null,
    sent_via: "ai",
    sent_by_user_id: null,
    sent_on_behalf_of_user_id: null,
    sent_at: "2026-12-03T20:05:00.000Z",
    delivered_at: null,
    read_at: null,
    metadata: {},
    edited_at: null,
    revoked_at: null,
    reply_to_message_id: null,
    created_at: "2026-12-03T20:05:00.000Z",
    template_name: null,
    template_language: null,
    updated_at: "2026-12-03T20:05:00.000Z",
  };
}

describe("drenarSuporteProativo", () => {
  it("caminho feliz: agente escreve, envia pelo 85, marca sent e carimba o agente na conversa", async () => {
    const { pool, mapa } = poolFalso([itemBase()], AGENTE_ID);
    const { admin, updatesConversas, insertsContatos } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: null,
    });
    const enviar = vi.fn<NonNullable<DepsDoDreno["enviarMensagem"]>>(async () => mensagemFake("sent"));
    let ctxEnviado: unknown;
    let inputEnviado: unknown;
    enviar.mockImplementation(async (_admin, ctx, input) => {
      ctxEnviado = ctx;
      inputEnviado = input;
      return mensagemFake("sent");
    });
    const resumo: ResumoDoDreno = await drenarSuporteProativo({
      pool,
      admin,
      llmCfg: {} as never,
      gerarTexto: async () => ({ ok: true, texto: "Oi, aqui é o suporte da FraLib." }),
      enviarMensagem: enviar,
    });
    expect(resumo).toMatchObject({ pendentes: 1, enviados: 1, bloqueados: 0, incertos: 0 });
    expect(mapa.get("outbox-1")?.["status"]).toBe("sent");
    expect(mapa.get("outbox-1")?.["sent_at"]).not.toBeNull();
    expect(insertsContatos).toHaveLength(1);
    expect(insertsContatos[0]).toMatchObject({ organization_id: ORG_SUPORTE, phone_number: "5513991159091" });
    expect(updatesConversas).toContainEqual({ active_ai_agent_id: AGENTE_ID });
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(ctxEnviado).toMatchObject({
      organization_id: ORG_SUPORTE,
      actor: { type: "ai_agent", id: AGENTE_ID, role: "ai_operator" },
      internalMessageId: "outbox-1",
    });
    expect(inputEnviado).toMatchObject({
      conversation_id: "conv-1",
      type: "text",
      body: "Oi, aqui é o suporte da FraLib.",
    });
  });

  it("canal fora de WORKING: a rodada inteira espera, sem gastar tentativa", async () => {
    const { pool, mapa } = poolFalso([itemBase()], AGENTE_ID);
    const { admin } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "SCAN_QR_CODE" },
      conversaExistente: null,
    });
    const enviar = vi.fn(async () => mensagemFake("sent"));
    const resumo = await drenarSuporteProativo({ pool, admin, llmCfg: {} as never, enviarMensagem: enviar });
    expect(resumo.motivoDoPulo).toBe("canal_suporte_sem_working");
    expect(enviar).not.toHaveBeenCalled();
    expect(mapa.get("outbox-1")?.["status"]).toBe("pending");
    expect(mapa.get("outbox-1")?.["tentativas"]).toBe(0);
  });

  it("canal com id divergente do documentado: não envia (o 85 pode ser outra sessão)", async () => {
    const { pool } = poolFalso([itemBase()], AGENTE_ID);
    const { admin } = adminFalso({
      canal: { id: "aaaaaaaa-aaaa-4000-8000-000000000001", organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: null,
    });
    const enviar = vi.fn(async () => mensagemFake("sent"));
    const resumo = await drenarSuporteProativo({ pool, admin, llmCfg: {} as never, enviarMensagem: enviar });
    expect(resumo.motivoDoPulo).toBe("canal_suporte_divergente");
    expect(enviar).not.toHaveBeenCalled();
  });

  it("falha de modelo: nada é enviado e o item volta para pending", async () => {
    const { pool, mapa } = poolFalso([itemBase()], AGENTE_ID);
    const { admin } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: { id: "conv-1" },
    });
    const enviar = vi.fn(async () => mensagemFake("sent"));
    const resumo = await drenarSuporteProativo({
      pool,
      admin,
      llmCfg: {} as never,
      gerarTexto: async () => ({ ok: false, reason: "modelo_indisponivel", detalhe: "503" }),
      enviarMensagem: enviar,
    });
    expect(resumo).toMatchObject({ enviados: 0, paraTentarDeNovo: 1 });
    expect(enviar).not.toHaveBeenCalled();
    expect(mapa.get("outbox-1")?.["status"]).toBe("pending");
    expect(mapa.get("outbox-1")?.["last_error"]).toContain("modelo_indisponivel");
  });

  it("falha 3 vezes: blocked + escala para o dono (audit)", async () => {
    const { pool, mapa } = poolFalso([itemBase({ tentativas: 2 })], AGENTE_ID);
    const { admin } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: { id: "conv-1" },
    });
    const resumo = await drenarSuporteProativo({
      pool,
      admin,
      llmCfg: {} as never,
      gerarTexto: async () => ({ ok: false, reason: "modelo_indisponivel" }),
      enviarMensagem: async () => mensagemFake("sent"),
    });
    expect(resumo).toMatchObject({ bloqueados: 1 });
    expect(mapa.get("outbox-1")?.["status"]).toBe("blocked");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "suporte_proativo.bloqueado", resourceId: "outbox-1" }),
    );
  });

  it("envio que lança com a mensagem em fila: uncertain, sem reenvio automático", async () => {
    const { pool, mapa } = poolFalso([itemBase()], AGENTE_ID);
    const { admin } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: { id: "conv-1" },
    });
    const resumo = await drenarSuporteProativo({
      pool,
      admin,
      llmCfg: {} as never,
      gerarTexto: async () => ({ ok: true, texto: "Oi." }),
      enviarMensagem: async () => {
        throw new Error("canal pediu para desacelerar");
      },
      lerStatusMensagem: async () => "queued",
    });
    expect(resumo).toMatchObject({ incertos: 1, enviados: 0 });
    expect(mapa.get("outbox-1")?.["status"]).toBe("uncertain");
  });

  it("mensagem failed: tentativa contada, volta para pending", async () => {
    const { pool, mapa } = poolFalso([itemBase()], AGENTE_ID);
    const { admin } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: { id: "conv-1" },
    });
    const resumo = await drenarSuporteProativo({
      pool,
      admin,
      llmCfg: {} as never,
      gerarTexto: async () => ({ ok: true, texto: "Oi." }),
      enviarMensagem: async () => mensagemFake("failed"),
    });
    expect(resumo).toMatchObject({ enviados: 0, paraTentarDeNovo: 1 });
    expect(mapa.get("outbox-1")?.["status"]).toBe("pending");
    expect(mapa.get("outbox-1")?.["tentativas"]).toBe(1);
  });

  it("sem agente de suporte publicado: nada é enviado nem carimbado", async () => {
    const { pool, mapa } = poolFalso([itemBase()], null);
    const { admin, updatesConversas } = adminFalso({
      canal: { id: CANAL_ID, organization_id: ORG_SUPORTE, status: "WORKING" },
      conversaExistente: { id: "conv-1" },
    });
    const enviar = vi.fn(async () => mensagemFake("sent"));
    const resumo = await drenarSuporteProativo({
      pool,
      admin,
      llmCfg: {} as never,
      gerarTexto: async () => ({ ok: false, reason: "sem_agente_publicado" }),
      enviarMensagem: enviar,
    });
    expect(enviar).not.toHaveBeenCalled();
    expect(updatesConversas).toHaveLength(0);
    expect(mapa.get("outbox-1")?.["status"]).toBe("pending");
    expect(resumo).toMatchObject({ enviados: 0 });
  });
});
