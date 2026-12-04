import { describe, expect, it } from "vitest";

import {
  buscarLeadPorIdFralib,
  enfileirarAvisoErroGeracao,
  parseEventoFalhaGeracao,
  type EventoFalhaGeracao,
} from "./outbox";

const EVENTO_BASE = {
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
} as Record<string, unknown>;

/** Admin falso: só os métodos que `outbox.ts` usa, com respostas por tabela. */
function adminFalso(respostas: Record<string, Array<{ data: unknown; error: unknown }>>) {
  const inserts: Array<{ tabela: string; linha: Record<string, unknown> }> = [];
  const from = (tabela: string) => {
    const fila = respostas[tabela] ?? [];
    const proxima = () => (fila.length > 1 ? (fila.shift() as { data: unknown; error: unknown }) : (fila[0] ?? { data: null, error: null }));
    let inseriu: Record<string, unknown> | null = null;
    const builder: Record<string, unknown> = {};
    const cadeia = () => builder;
    builder["select"] = cadeia;
    builder["eq"] = cadeia;
    builder["in"] = cadeia;
    builder["gt"] = cadeia;
    builder["limit"] = cadeia;
    builder["insert"] = (linha: Record<string, unknown>) => {
      inserts.push({ tabela, linha });
      inseriu = linha;
      return builder;
    };
    builder["maybeSingle"] = async () => proxima();
    builder["single"] = async () => {
      if (inseriu) return { data: { id: "outbox-1", ...inseriu }, error: null };
      return proxima();
    };
    return builder;
  };
  return { admin: { from } as never, inserts };
}

describe("parseEventoFalhaGeracao", () => {
  it("aceita o payload completo da FraLib", () => {
    const parsed = parseEventoFalhaGeracao(EVENTO_BASE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.evento).toMatchObject({
      externalId: "fralib_lead_11111111-1111-4111-8111-111111111111_falha_job-1",
      tenantId: 89,
      telefoneTenant: "5513991159091",
      erroTipo: "modelo_fora_do_ar",
      erroCodigo: "FRALIB_LLM_SERVER_ERROR",
    });
    expect(parsed.evento.proximaTentativaEm).toBe("2026-12-03T21:00:00.000Z");
  });

  it("aceita tenant_id como string (form-urlencoded) e normaliza o telefone", () => {
    const parsed = parseEventoFalhaGeracao({ ...EVENTO_BASE, tenant_id: "89", telefone_tenant: "+55 (13) 99115-9091" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.evento.tenantId).toBe(89);
    expect(parsed.evento.telefoneTenant).toBe("5513991159091");
  });

  it("recusa sem external_id e sem telefone do tenant — sem destino, sem outbox", () => {
    expect(parseEventoFalhaGeracao({ ...EVENTO_BASE, external_id: "  " }).ok).toBe(false);
    expect(parseEventoFalhaGeracao({ ...EVENTO_BASE, telefone_tenant: "123" }).ok).toBe(false);
    expect(parseEventoFalhaGeracao({ ...EVENTO_BASE, telefone_tenant: undefined }).ok).toBe(false);
  });

  it("recusa lead_id fora do formato uuid e assume 'outro' sem erro_tipo", () => {
    expect(parseEventoFalhaGeracao({ ...EVENTO_BASE, lead_id: "nao-um-uuid" }).ok).toBe(false);
    const parsed = parseEventoFalhaGeracao({ ...EVENTO_BASE, erro_tipo: undefined });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.evento.erroTipo).toBe("outro");
  });
});

describe("enfileirarAvisoErroGeracao", () => {
  const evento = (parseEventoFalhaGeracao(EVENTO_BASE) as { ok: true; evento: EventoFalhaGeracao }).evento;

  it("insere a tarefa com os campos do evento", async () => {
    const { admin, inserts } = adminFalso({});
    const resultado = await enfileirarAvisoErroGeracao(admin, {
      organizationId: "org-1",
      evento,
      leadIdDeskcomm: "lead-1",
      requestId: "req-1",
    });
    expect(resultado).toEqual({ inserido: true, id: "outbox-1", duplicado: false });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.linha).toMatchObject({
      organization_id: "org-1",
      external_id: evento.externalId,
      kind: "site_generation_failed",
      lead_id: "lead-1",
      telefone_tenant: "5513991159091",
      erro_tipo: "modelo_fora_do_ar",
      status: "pending",
    });
  });

  it("o reenvio do mesmo external_id é duplicado, sem segundo insert", async () => {
    const { admin, inserts } = adminFalso({
      suporte_proativo_outbox: [{ data: { id: "outbox-1" }, error: null }],
    });
    const resultado = await enfileirarAvisoErroGeracao(admin, {
      organizationId: "org-1",
      evento,
      leadIdDeskcomm: "lead-1",
      requestId: "req-1",
    });
    expect(resultado).toEqual({ inserido: false, duplicado: true, motivo: "external_id", id: "outbox-1" });
    expect(inserts).toHaveLength(0);
  });

  it("o mesmo lead com o mesmo erro dentro de 24h é duplicado por cooldown", async () => {
    const { admin, inserts } = adminFalso({
      // 1ª leitura (external_id): nada; 2ª (cooldown): o item vivo.
      suporte_proativo_outbox: [
        { data: null, error: null },
        { data: { id: "outbox-antiga" }, error: null },
      ],
    });
    const resultado = await enfileirarAvisoErroGeracao(admin, {
      organizationId: "org-1",
      evento: { ...evento, externalId: "fralib_lead_11111111-1111-4111-8111-111111111111_falha_job-2" },
      leadIdDeskcomm: "lead-1",
      requestId: "req-1",
    });
    expect(resultado).toEqual({ inserido: false, duplicado: true, motivo: "cooldown_24h", id: "outbox-antiga" });
    expect(inserts).toHaveLength(0);
  });

  it("a corrida no índice único vira duplicado, não 500", async () => {
    const { admin } = adminFalso({});
    // O insert devolve 23505: simula a segunda batida simultânea. O contador
    // vive FORA do builder: a busca do vencedor é um `from()` novo, e um
    // contador por builder nunca chegaria nela.
    const estado = { chamadas: 0 };
    const adminCorrida = {
      from: (tabela: string) => {
        if (tabela === "suporte_proativo_outbox") {
          const builder: Record<string, unknown> = {};
          const cadeia = () => builder;
          builder["select"] = cadeia;
          builder["eq"] = cadeia;
          builder["in"] = cadeia;
          builder["gt"] = cadeia;
          builder["limit"] = cadeia;
          builder["maybeSingle"] = async () => {
            estado.chamadas += 1;
            // 1ª: external_id (nada); 2ª: cooldown (nada); 3ª: vencedor da corrida.
            return estado.chamadas <= 2
              ? { data: null, error: null }
              : { data: { id: "outbox-vencedora" }, error: null };
          };
          builder["insert"] = () => builder;
          builder["single"] = async () => ({ data: null, error: { code: "23505", message: "duplicate key" } });
          return builder;
        }
        return (admin as { from: (t: string) => unknown }).from(tabela);
      },
    } as never;
    const resultado = await enfileirarAvisoErroGeracao(adminCorrida, {
      organizationId: "org-1",
      evento,
      leadIdDeskcomm: "lead-1",
      requestId: "req-1",
    });
    expect(resultado).toEqual({ inserido: false, duplicado: true, motivo: "external_id", id: "outbox-vencedora" });
  });

  it("buscarLeadPorIdFralib casa pelo external_id do site_ready, não pelo do evento", async () => {
    const { admin } = adminFalso({
      crm_leads: [{ data: { id: "lead-1", contact_id: "contato-1" }, error: null }],
    });
    const lead = await buscarLeadPorIdFralib(admin, "org-1", "11111111-1111-4111-8111-111111111111");
    expect(lead).toEqual({ id: "lead-1", contactId: "contato-1" });
  });
});

describe("o aviso nunca promete o que não aconteceu", () => {
  it("o parse não guarda `credito_consumido` — o estorno não entra na outbox", () => {
    const parsed = parseEventoFalhaGeracao(EVENTO_BASE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.evento).not.toHaveProperty("creditoConsumido");
    expect(JSON.stringify(parsed.evento)).not.toMatch(/credito_consumido|estorno|reembolso/);
  });
});
