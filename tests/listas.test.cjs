const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { createClient } = require("@supabase/supabase-js");

function carregar(arquivo, dependencias = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(arquivo, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, nome => dependencias[nome]);
  return exports;
}

const { paginarParticipantes, correspondeBusca, normalizarTextoBusca, compararNomes } =
  carregar("lib/listasParticipantes.ts");

for (const tamanho of [0, 999, 1000, 1001, 2501]) {
  test("pagina sem perdas ou repeticoes: " + tamanho, async () => {
    const linhas = Array.from({ length: tamanho }, (_, i) => ({ id: (tamanho - i) * 2 }));
    const resultado = await paginarParticipantes(async (cursor, limite) => ({
      data: linhas.filter(p => cursor === null || p.id < cursor).slice(0, limite),
      error: null,
    }));
    assert.deepEqual(resultado.data, linhas);
  });
}

test("nao publica pagina parcial com erro ou cursor repetido", async () => {
  const pagina = { data: Array(1000).fill({ id: 1 }), error: null };
  for (const segunda of [pagina, { data: null, error: new Error() }]) {
    const resultado = await paginarParticipantes(async cursor => cursor ? segunda : pagina);
    assert.equal(resultado.data, null);
    assert.ok(resultado.error);
  }
});

test("busca por nome e telefone reutiliza os campos normalizados", () => {
  let leituras = 0;
  const pessoa = {
    get nome() { leituras++; return "João"; },
    get whatsapp() { leituras++; return "119876"; },
  };
  for (const termo of ["", " JOÃO ", "joa", "987"]) {
    assert.ok(correspondeBusca(pessoa, normalizarTextoBusca(termo)));
  }
  assert.equal(leituras, 2);
  assert.equal(correspondeBusca({ nome: "Ana", whatsapp: null }, "joa"), false);
  assert.equal(compararNomes("João", "joao"), 0);
});

// Transporte local. Os dois PATCH chegam antes de avaliar os filtros sobre a linha compartilhada.
function cenario(presente, modo = "") {
  const linha = { id: 4, nome: "Ana", lista_id: 3, presente,
    entrada_confirmada_em: presente ? "2026-12-01T15:00:00.000Z" : null };
  const logs = [];
  const consultas = [];
  let liberar;
  const barreira = new Promise(resolve => { liberar = resolve; });

  function operador(usuario) {
    const cliente = createClient("https://teste.invalid", "teste", {
      global: {
        fetch: async (url, init) => {
          const { pathname, searchParams: q } = new URL(url);
          const tabela = pathname.split("/").pop();
          if (tabela === "usuarios") return Response.json({ id: usuario, role: "staff" });
          if (tabela === "evento_staff") {
            assert.equal(q.get("usuario_id"), "eq." + usuario);
            assert.equal(q.get("evento_id"), "eq.7");
            return Response.json(modo === "negado" ? [] : [{ id: 1 }]);
          }
          if (tabela === "eventos") return Response.json([{ id: 7, nome: "Festa" }]);
          if (tabela === "audit_logs") {
            logs.push(...JSON.parse(init.body));
            return new Response(null, { status: 201 });
          }
          assert.equal(tabela, "participantes");
          assert.equal(q.get("id"), "eq.4");
          assert.equal(q.get("evento_id"), "eq.7");
          consultas.push(init.method);
          if (modo === "outro evento") return Response.json([]);
          if (init.method === "GET") {
            if (modo === "erro leitura") return Response.json({}, { status: 400 });
          } else {
            assert.equal(init.method, "PATCH");
            if (modo === "erro escrita") return Response.json({}, { status: 400 });
            const dados = JSON.parse(init.body);
            if (modo === "concorrente") {
              if (consultas.length === 2) liberar();
              await barreira;
            }
            if (dados.presente) {
              assert.equal(q.get("or"), "(presente.eq.false,presente.is.null)");
              if (linha.presente === true) return Response.json([]);
            } else {
              assert.equal(q.get("presente"), "eq.true");
              if (linha.presente !== true) return Response.json([]);
            }
            Object.assign(linha, dados);
          }
          return Response.json([Object.fromEntries(q.get("select").split(",").map(k => [k, linha[k]]))]);
        },
      },
    });
    cliente.auth.getUser = async () => ({ data: { user: { id: usuario } } });
    const deps = {
      "next/server": { NextResponse: Response },
      "@/lib/roles": carregar("lib/roles.ts"),
      "@/lib/supabaseAdmin": { supabaseAdmin: cliente },
    };
    deps["@/lib/auditoria"] = carregar("lib/auditoria.ts", deps);
    const { PATCH } = carregar("app/api/participantes/route.ts", deps);
    return async action => {
      const resposta = await PATCH(new Request("https://teste.invalid", {
        method: "PATCH", headers: modo === "sem token" ? {} : { authorization: "Bearer " + usuario },
        body: JSON.stringify({ action, eventoId: 7, participanteId: 4 }),
      }));
      return { status: resposta.status, ...await resposta.json() };
    };
  }
  return { linha, logs, consultas, operador };
}

for (const action of ["checkin", "undo-checkin"]) {
  const entrada = action === "checkin";
  test(action + " concorrente tem um vencedor e uma auditoria", async () => {
    const { operador, logs, consultas, linha } = cenario(!entrada, "concorrente");
    const respostas = await Promise.all([operador("a")(action), operador("b")(action)]);
    assert.deepEqual(respostas.map(r => r.status).sort(), [200, 409]);
    const vencedor = respostas.findIndex(r => r.status === 200);
    const conflito = respostas[1 - vencedor];
    assert.match(conflito.error, entrada ? /entrada já foi registrada/ : /já está sem check-in/);
    assert.equal(linha.presente, entrada);
    assert.equal(conflito.participante.presente, entrada);
    assert.equal(conflito.participante.entrada_confirmada_em, respostas[vencedor].participante.entrada_confirmada_em);
    assert.equal("lista_id" in respostas[vencedor].participante, false);
    assert.deepEqual(consultas, ["PATCH", "PATCH", "GET"]);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].usuario_id, ["a", "b"][vencedor]);
    assert.equal(logs[0].lista_id, 3);
    assert.equal(logs[0].acao, entrada ? "checkin_realizado" : "checkin_desfeito");
    assert.match(logs[0].descricao, /Ana no evento Festa/);
    assert.deepEqual(logs[0].dados_anteriores, { presente: !entrada });
    assert.deepEqual(logs[0].dados_novos, { presente: entrada });
  });

  for (const [modo, status] of [
    ["sem token", 401], ["negado", 403], ["outro evento", 404],
    ["erro escrita", 400], ["erro leitura", 500],
  ]) {
    test(action + " " + modo, async () => {
      const { operador, logs, consultas, linha } = cenario(modo === "erro leitura" ? entrada : !entrada, modo);
      const antes = { ...linha };
      const resposta = await operador("a")(action);
      assert.equal(resposta.status, status);
      assert.equal(resposta.participante, undefined);
      assert.deepEqual(linha, antes);
      assert.equal(logs.length, 0);
      assert.deepEqual(consultas, status === 401 || status === 403 ? [] :
        status === 400 ? ["PATCH"] : ["PATCH", "GET"]);
    });
  }
}

test("repetições preservam horário, desfazer libera nova entrada", async () => {
  const { operador, logs, linha, consultas } = cenario(true);
  const enviar = operador("a");
  const original = linha.entrada_confirmada_em;
  assert.equal((await enviar("checkin")).status, 409);
  assert.equal(linha.entrada_confirmada_em, original);
  assert.equal((await enviar("undo-checkin")).status, 200);
  assert.equal(linha.entrada_confirmada_em, null);
  assert.equal((await enviar("undo-checkin")).status, 409);
  assert.equal((await enviar("checkin")).status, 200);
  assert.ok(Date.parse(linha.entrada_confirmada_em));
  assert.equal(logs.length, 2);
  assert.deepEqual(consultas, ["PATCH", "GET", "PATCH", "PATCH", "GET", "PATCH"]);
});

test("presença nula equivale a pendente", async () => {
  const { operador, logs, linha } = cenario(null);
  const enviar = operador("a");
  const conflito = await enviar("undo-checkin");
  assert.equal(conflito.status, 409);
  assert.equal(conflito.participante.presente, false);
  assert.equal(linha.presente, null);
  assert.equal((await enviar("checkin")).status, 200);
  assert.equal(linha.presente, true);
  assert.equal(logs.length, 1);
});

// Exercita os trechos das telas sem montar o navegador ou carregar clientes de produção.
function trecho(fonte, inicio, fim) {
  const a = fonte.indexOf(inicio);
  const b = fonte.indexOf(fim, a);
  assert.ok(a >= 0 && b > a, inicio);
  return fonte.slice(a, b);
}

function compilar(fonte, ambiente = {}) {
  const { outputText } = ts.transpileModule(fonte, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", ...Object.keys(ambiente), outputText)(exports, ...Object.values(ambiente));
  return exports;
}

const ler = arquivo => fs.readFileSync(arquivo, "utf8").replaceAll("\r", "");
const raiz = "app/admin/eventos/[slug]/";
const painel = ler(raiz + "page.tsx");
const roles = carregar("lib/roles.ts");

for (const tela of ["checkin/page.tsx", "page.tsx"]) {
  for (const action of ["checkin", "undo-checkin"]) {
    test(tela + " sincroniza somente o participante em conflito " + action, async () => {
      const presente = action === "checkin";
      const atual = { id: 4, presente, entrada_confirmada_em: presente ? "2026-12-01T15:00:00Z" : null };
      const outro = { id: 5 };
      const pessoa = { id: 4, nome: "Ana", presente: !presente };
      let lista = [pessoa, outro];
      let mensagem, chamadas = 0, ultimo = pessoa;
      const fonte = trecho(ler(raiz + tela), "async function atualizarCheckinParticipante", "async function fazerCheckin");
      const pagina = compilar("export " + fonte, {
        evento: { id: 7 },
        supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "teste" } } }) } },
        fetch: async () => {
          chamadas++;
          return Response.json({ participante: atual, error: "Aviso de conflito" }, { status: 409 });
        },
        setProcessandoParticipanteId() {},
        setMensagemParticipante: valor => { mensagem = valor; },
        setUltimoCheckin: fn => { ultimo = fn(ultimo); },
        setParticipantes: fn => { lista = fn(lista); },
      });
      const portaria = tela.startsWith("checkin");
      await pagina.atualizarCheckinParticipante(portaria ? pessoa : pessoa.id, action);
      assert.equal(chamadas, 1);
      assert.deepEqual(lista[0], { ...pessoa, ...atual });
      assert.equal(lista[1], outro);
      assert.match(mensagem.texto, /Aviso de conflito/);
      if (portaria) assert.equal(ultimo, null);
    });
  }
}

test("staff carrega listas restritas e produtor exporta o evento e uma lista com mais de mil linhas", async () => {
  const XLSX = require("xlsx");
  const listasEvento = [{ id: 1, nome: "A", regra: "R1" }, { id: 2, nome: "B", regra: "R2" }];
  const linhas = Array.from({ length: 2501 }, (_, i) => ({
    id: 2501 - i, nome: "Pessoa " + i, whatsapp: "00" + i, email: i + "@example.invalid",
    lista_id: i % 2 + 1, presente: i % 3 === 0,
    entrada_confirmada_em: i % 3 === 0 ? "2026-12-17T02:30:00Z" : null,
  }));
  let participantes, arquivo, colunas, listas, paginas = 0;
  const supabase = {
    from(tabela) {
      let dados = linhas;
      return {
        select(campos) { if (tabela === "listas_evento") colunas = campos; return this; },
        eq(k, v) { assert.equal(k, "evento_id"); assert.equal(v, 7); return this; },
        lt(k, v) { dados = dados.filter(x => x.id < v); return this; },
        order() { return tabela === "listas_evento" ? { data: listasEvento } : this; },
        range(a, b) { paginas++; return { data: dados.slice(a, b + 1), count: linhas.length, error: null }; },
      };
    },
  };
  const constantes = trecho(painel, "const PARTICIPANTES_POR_LOTE", "function rotuloTipoLista");
  const carga = compilar(constantes + trecho(painel, "  async function carregarListas", "  async function salvarListaEvento")
    .replace("async function carregarDados", "export async function carregarDados"), {
    ...roles, slug: "teste", supabase,
    validarAcessoEvento: async () => ({ autorizado: true, evento: { id: 7 }, role: "staff" }),
    setAcessoNegado() {}, setRoleUsuario() {}, setEvento() {},
    setParticipantes: valor => { participantes = valor; },
    setTotalParticipantes: n => assert.equal(n, 2501),
    setListasEvento: valor => { listas = valor; },
  });
  await carga.carregarDados();
  assert.equal(paginas, 3);
  assert.deepEqual(participantes, linhas);
  assert.deepEqual(listas, listasEvento);
  assert.equal(colunas, "id,nome,tipo_lista,tipo_visibilidade,regra,ativa,slug,created_at");
  assert.equal(roles.canExportParticipantsRole("staff"), false);
  assert.equal(roles.canEditListRole("staff"), false);

  const exportacao = compilar(constantes + trecho(painel, "  function infoLista", "// ANAL") +
    trecho(painel, "  function montarLinhasParticipantesExportacao", "// EXPORTAR XML")
      .replace("function exportarExcel", "export function exportarExcel"), {
    ...roles, XLSX, evento: { nome: "Teste" }, roleUsuario: "produtor", listaAtualExportacaoId: 1,
    listasEvento, participantes, saveAs: blob => { arquivo = blob; },
  });
  for (const escopo of ["evento-completo", "lista-atual"]) {
    exportacao.exportarExcel(escopo);
    const wb = XLSX.read(await arquivo.arrayBuffer(), { type: "array" });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets.Participantes, { header: 1, defval: "" });
    const base = participantes.filter(p => escopo === "evento-completo" || p.lista_id === 1);
    assert.equal(rows.length, base.length + 10);
    assert.equal(Number(rows[6][1]), base.length);
    assert.equal(Number(rows[7][1]), base.filter(p => p.presente).length);
    base.forEach((p, i) => assert.deepEqual(rows[i + 10], [
      String(i + 1), p.nome, p.whatsapp, p.email, p.lista_id === 1 ? "A" : "B", "R" + p.lista_id,
      p.presente ? "PRESENTE" : "PENDENTE",
      p.presente ? new Date(p.entrada_confirmada_em).toLocaleTimeString("pt-BR") : "", "",
    ]));
  }
});

test("criação e edição preservam horários de Brasília na virada do ano", () => {
  const edicao = ler(raiz + "editar/page.tsx");
  const criacao = ler("app/admin/criar-evento/page.tsx");
  const a = "2026-12-31T23:30", b = "2027-01-01T01:30";
  const inicio = "2027-01-01T02:30:00.000Z", fim = "2027-01-01T04:30:00.000Z";
  for (const fonte of [criacao, edicao]) {
    const datas = compilar("export function converter(inicioEvento, terminoEvento) {" +
      trecho(fonte, "const inicioDate =", "if (Number.isNaN(inicioDate") +
      "return [inicioDate.toISOString(), terminoDate.toISOString()]; }");
    assert.deepEqual(datas.converter(a, b), [inicio, fim]);
  }
  const funcoes = compilar("export " + trecho(edicao, "function paraCampoBrasilia", "const TAMANHO_MAXIMO_BANNER") +
    "export function payload(inicioEvento, terminoEvento, originais) {" +
    trecho(edicao, "const inicioDate =", "if (Number.isNaN(inicioDate") +
    trecho(edicao, "const [dataInicio, horaInicio]", "const payload =") +
    "return {" + trecho(edicao, "...(inicioEvento !==", "local_evento: localEvento") + "}}");
  assert.equal(funcoes.paraCampoBrasilia(inicio), a);
  assert.deepEqual(funcoes.payload(a, b, { inicio: a, termino: b }), {});
  assert.deepEqual(funcoes.payload(a, b, { inicio: a }), { termino_evento: fim });
  assert.deepEqual(funcoes.payload(a, b, {}), {
    inicio_evento: inicio, termino_evento: fim, hora_evento: "23:30", data_evento: "2026-12-31",
  });
});
