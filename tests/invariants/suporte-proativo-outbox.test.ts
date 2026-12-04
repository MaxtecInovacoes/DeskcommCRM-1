/**
 * A OUTBOX DO SUPORTE PROATIVO É SERVER-SIDE ONLY — E ISSO SE MEDE.
 *
 * `suporte_proativo_outbox` (migration 9517) guarda o aviso de erro de
 * geração de site que vai para o tenant no WhatsApp: para quem, qual erro,
 * quando tentar de novo. É o livro de trabalho do drenador (`cron
 * suporte-proativo`) e do webhook de entrada — nenhum papel de navegador tem
 * nada a fazer ali: a leitura pelo client de sessão exporia a fila de avisos
 * de um tenant ao próprio tenant (e, sem policy de tenant, a todos).
 *
 * Por isso ela NÃO está em `rls-isolation.test.ts` (o molde de lá mede "o
 * usuário da org A vê ZERO linhas da org B", pergunta que pressupõe que
 * `authenticated` ALCANÇA a tabela e é filtrado por policy). Aqui
 * `authenticated` não alcança coisa nenhuma: RLS ligada, zero policies,
 * grants revogados. Deny-all é MAIS restritivo que isolamento por tenant,
 * não menos — e criar uma policy para "consertar" a contagem passaria a
 * SERVIR a outbox pelo PostgREST.
 *
 * Molde: `tests/invariants/credencial-de-anuncios-e-server-side.test.ts`
 * (deny-all com `permission denied` medido sob `set role`).
 */
import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { motivoDoErro, sql } from "./psql-transporte";

const TABELA = "suporte_proativo_outbox";
const ORG = "60000000-0000-4000-8000-000000000060";

function erroSob(papel: string, comando: string): string | null {
  try {
    sql(`set role ${papel};\n${comando};\nreset role;`);
    return null;
  } catch (err) {
    return motivoDoErro(err);
  }
}

function esperaBarrado(papel: string, comando: string): void {
  const erro = erroSob(papel, comando);
  expect(erro, `\`${papel}\` executou "${comando}" SEM erro — a tabela está exposta`).not.toBeNull();
  expect(erro).toContain("permission denied");
}

function privilegiosDe(papel: string): string {
  return sql(`
    select coalesce(string_agg(distinct privilege_type, ',' order by privilege_type), 'NENHUM')
      from information_schema.role_table_grants
     where table_schema = 'public'
       and table_name = '${TABELA}'
       and grantee = '${papel}';
  `).trim();
}

describe("a lista do `rls-isolation` e esta não se sobrepõem", () => {
  it(`\`${TABELA}\` NÃO está em \`TABLES\` do rls-isolation — e não pode entrar`, () => {
    const fonte = readFileSync(join(__dirname, "rls-isolation.test.ts"), "utf8");
    const lista = /export const TABLES = \[([\s\S]*?)\] as const;/.exec(fonte);
    expect(lista, "não achei `export const TABLES` no rls-isolation — a sonda cegou").not.toBeNull();
    const naLista = (lista?.[1] ?? "")
      .split("\n")
      .map((l) => /^\s*"([a-z_]+)",/.exec(l)?.[1])
      .filter((v): v is string => Boolean(v));
    expect(naLista.length, "extraí zero nomes da lista — a sonda cegou").toBeGreaterThan(5);
    expect(
      naLista.includes(TABELA),
      `\`${TABELA}\` entrou em TABLES do rls-isolation. Ela é deny-all (RLS ligada, ` +
        "zero policies, grants revogados): lá o caso vai falhar com `permission denied`, " +
        "e criar policy para consertá-lo expõe a outbox pelo PostgREST. A prova dela é ESTE arquivo.",
    ).toBe(false);
  });
});

describe("o PostgREST não serve a outbox do suporte proativo", () => {
  it("a tabela EXISTE no baseline — controle positivo da sonda", () => {
    const existe = sql(`
      select count(*) from information_schema.tables
       where table_schema = 'public' and table_name = '${TABELA}';
    `).trim();
    expect(existe, `\`${TABELA}\` não está no baseline — o kit self-host não a cria`).toBe("1");
  });

  it("`anon` não tem privilégio NENHUM", () => {
    expect(privilegiosDe("anon")).toBe("NENHUM");
  });

  it("`authenticated` também não tem — nenhuma tela lê isto pelo client de sessão", () => {
    expect(privilegiosDe("authenticated")).toBe("NENHUM");
  });

  it("`service_role` CONTINUA com os quatro verbos — controle positivo do papel que usa", () => {
    const privilegios = privilegiosDe("service_role");
    expect(privilegios).toContain("SELECT");
    expect(privilegios).toContain("INSERT");
    expect(privilegios).toContain("UPDATE");
    expect(privilegios).toContain("DELETE");
  });

  it("`anon` é BARRADO ao ler — permission denied, não zero linhas", () => {
    esperaBarrado("anon", `select id from public.${TABELA}`);
  });

  it("`authenticated` é BARRADO ao ler — até na própria organização", () => {
    esperaBarrado("authenticated", `select id from public.${TABELA}`);
  });

  it("`authenticated` é BARRADO ao escrever", () => {
    esperaBarrado(
      "authenticated",
      `insert into public.${TABELA}(organization_id, external_id, telefone_tenant, erro_tipo) values ('${ORG}', 'x', '5511999990000', 'outro')`,
    );
  });

  it("a RLS está LIGADA — o segundo degrau, para o dia em que o grant voltar", () => {
    const ligada = sql(`
      select relrowsecurity from pg_class where oid = 'public.${TABELA}'::regclass;
    `).trim();
    expect(ligada, "RLS desligada: o revoke vira a única defesa").toBe("t");
  });

  it("não há policy nenhuma — servir esta tabela nunca foi a intenção", () => {
    const quantas = sql(`
      select count(*) from pg_policies
       where schemaname = 'public' and tablename = '${TABELA}';
    `).trim();
    expect(
      quantas,
      "alguém criou policy: a tabela passa a ser SERVIDA pelo PostgREST, e a outbox " +
        "fica atrás de uma regra em vez de atrás da ausência de privilégio",
    ).toBe("0");
  });

  it("é tenant-aware de verdade — `organization_id` NOT NULL com FK em cascata", () => {
    const coluna = sql(`
      select is_nullable from information_schema.columns
       where table_schema = 'public' and table_name = '${TABELA}'
         and column_name = 'organization_id';
    `).trim();
    expect(coluna, `\`${TABELA}\` não tem organization_id`).toBe("NO");

    const cascata = sql(`
      select count(*) from information_schema.table_constraints tc
       join information_schema.referential_constraints rc
         on rc.constraint_name = tc.constraint_name
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
       where tc.table_schema = 'public' and tc.table_name = '${TABELA}'
         and tc.constraint_type = 'FOREIGN KEY'
         and kcu.column_name = 'organization_id'
         and rc.delete_rule = 'CASCADE';
    `).trim();
    expect(cascata, "a FK de organization_id não é ON DELETE CASCADE").not.toBe("0");
  });
});

describe("o servidor grava e lê — e o dedup por external_id segura o reenvio", () => {
  it("`service_role` insere, lê e apaga a linha (o caminho do webhook e do drenador)", () => {
    sql(`insert into organizations(id, slug, legal_name, display_name) values ('${ORG}', 'suporte-proativo', 'S', 'S') on conflict (id) do nothing;`);
    const erro = erroSob(
      "service_role",
      `insert into public.${TABELA}(organization_id, external_id, telefone_tenant, erro_tipo) values ('${ORG}', 'fralib_lead_x_falha_j1', '5511999990000', 'modelo_fora_do_ar')`,
    );
    expect(erro, "service_role não conseguiu inserir — o servidor não enfileira o aviso").toBeNull();
    const quantas = sql(`
      set role service_role;
      select count(*) from public.${TABELA} where organization_id = '${ORG}' and external_id = 'fralib_lead_x_falha_j1';
      reset role;
    `).trim().split("\n").pop();
    expect(quantas).toBe("1");
    // O reenvio exato do mesmo evento cai no índice único — sem segunda tarefa.
    const erroReenvio = erroSob(
      "service_role",
      `insert into public.${TABELA}(organization_id, external_id, telefone_tenant, erro_tipo) values ('${ORG}', 'fralib_lead_x_falha_j1', '5511999990000', 'modelo_fora_do_ar')`,
    );
    expect(erroReenvio).toContain("duplicate key");
    sql(`delete from public.${TABELA} where organization_id = '${ORG}' and external_id = 'fralib_lead_x_falha_j1';`);
  });

  it("o CHECK de status recusa status fora do vocabulário", () => {
    const erro = erroSob(
      "service_role",
      `insert into public.${TABELA}(organization_id, external_id, telefone_tenant, erro_tipo, status) values ('${ORG}', 'fralib_lead_x_falha_j2', '5511999990000', 'outro', 'enviado')`,
    );
    expect(erro, "status fora do vocabulário entrou — o drenador leria um estado que não conhece").not.toBeNull();
  });
});
