const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { createClient } = require("@supabase/supabase-js");

const cache = new Map();
function carregar(arquivo, deps = {}) {
  if (!cache.has(arquivo)) {
    const { outputText } = ts.transpileModule(fs.readFileSync(arquivo, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    cache.set(arquivo, new Function("exports", "require", outputText));
  }
  const exports = {};
  cache.get(arquivo)(exports, nome => deps[nome]);
  return exports;
}

const nomes = carregar("lib/participantes.ts");
const chave = nomes.normalizarNomeParticipante;
test("maiúsculas, acentos, cedilha, NFC e NFD", () => {
  for (const nome of ["João", "Joao", "JOAO", "jOAO", "Joa\u0303o"]) {
    assert.equal(chave(nome), "joao");
  }
  assert.equal(chave("CONCEIÇÃO"), chave("conceição"));
  assert.equal(chave("Gonçalves"), "goncalves");
});
test("espaços Unicode, tabulações, caracteres invisíveis e vazios", () => {
  assert.equal(chave(" \u200bJo\u00ADão\u00a0\u202F \t\u3000da\u0085Silva\ufeff"), "joao da silva");
  for (const nome of ["", " \t\u200b", "\u2060\ufeff", null, "\u0301"]) assert.equal(chave(nome), "");
  assert.equal(nomes.validarNomeCompletoParticipante("\u200b\u200b \u200b\u200b").valido, false);
  assert.deepEqual(nomes.extrairNomesUnicosPorLinha("João\nJoao\nMaria\n\u200b"), ["João", "Maria"]);
});
test("pontuação, hífens, apóstrofos e outros nomes permanecem distintos", () => {
  const casos = ["Ana-Maria", "Ana Maria", "Ana.Maria", "D'Ávila", "Dávila", "D’Ávila", "Anna Maria"];
  assert.equal(new Set(casos.map(chave)).size, casos.length);
});

const existente = {
  id: 81, evento_id: 7, lista_id: 1, nome: "João da Silva", nome_normalizado: "joao da silva",
  whatsapp: "1111111", email: "teste@example.invalid", observacoes: "sigiloso",
  presente: true, entrada_confirmada_em: "2026-11-02T14:00:00Z",
};
const cadastro = { modo: "single", eventoId: 7, listaId: 2, participante: { nome: "JOAO DA SILVA" } };
const mover = { modo: "mover", eventoId: 7, listaId: 2, participanteId: 81, origemId: 1, nome: existente.nome };
const remover = { modo: "remover", confirmar: true, eventoId: 7, participanteId: 81,
  origemId: 1, nome: existente.nome };
const publico = { slug: "evento", listaSlug: "nova", nomes: ["JOAO DA SILVA"] };

// Transporte sem rede com o índice real por lista e sem RPC.
function ambiente(opcoes = {}) {
  const registros = opcoes.vazio ? [] : [{ ...existente }];
  const auditoria = [];
  const operacoes = [];
  const listas = [
    { id: 1, nome: "Antiga", evento_id: 7, slug: "antiga" },
    { id: 2, nome: "Nova", evento_id: 7, slug: "nova" },
    { id: 3, nome: "Outro", evento_id: 8, slug: "outra" },
  ];
  let colisao = opcoes.indiceAntigo;

  function cliente(anonimo) {
    const client = createClient("https://teste.invalid", "ficticio", {
      global: { fetch: async (url, init) => {
        const { pathname, searchParams: q } = new URL(url);
        const tabela = pathname.split("/").pop();
        const body = init.body ? JSON.parse(init.body) : null;
        const igual = campo => q.get(campo)?.slice(3);
        const evento = Number(igual("evento_id"));
        if (tabela === "usuarios") return Response.json({ id: "u", role: opcoes.role ?? "staff" });
        if (tabela === "evento_staff" || tabela === "evento_produtores") {
          return Response.json(opcoes.negado ? [] : [{ id: 1 }]);
        }
        if (tabela === "eventos") {
          if (!anonimo) return Response.json([{ id: Number(igual("id")), nome: "Evento" }]);
          assert.equal(q.get("ativo"), "eq.true");
          return Response.json([{ id: 7 }]);
        }
        if (tabela === "listas_evento") {
          if (anonimo) assert.equal(q.get("ativa"), "eq.true");
          return Response.json(listas.filter(l => l.evento_id === evento &&
            (!igual("slug") || igual("slug") === l.slug) &&
            (!q.get("id")?.startsWith("eq.") || Number(igual("id")) === l.id))
            .map(l => ({ ...l, tipo_visibilidade: opcoes.privada ? "privada" : "publica",
              tipo_lista: opcoes.vip ? "vip" : "simples" })));
        }
        assert.equal(tabela, "participantes");
        operacoes.push(init.method);
        if (init.method === "POST") {
          if (anonimo && opcoes.semPermissao) return Response.json({ code: "42501", details: JSON.stringify(existente) }, { status: 403 });
          assert.equal(q.has("on_conflict"), false);
          if (colisao) {
            colisao = false;
            registros.push({ ...existente });
            return Response.json({ code: "23505", details: JSON.stringify(existente) }, { status: 409 });
          }
          const novos = [];
          for (const p of body) {
            assert.equal(p.nome_normalizado, chave(p.nome));
            if (registros.some(r => r.lista_id === p.lista_id && r.nome_normalizado === p.nome_normalizado)) {
              return Response.json({ code: "23505", details: JSON.stringify(existente) }, { status: 409 });
            } else {
              novos.push({ ...p, id: 100 + registros.length + novos.length });
            }
          }
          registros.push(...novos);
          return anonimo ? new Response(null, { status: 201 }) : Response.json(novos);
        }
        if (init.method === "DELETE") {
          assert.ok(!anonimo);
          if (opcoes.erroExclusao) return Response.json({ message: "falha" }, { status: 400 });
          const i = registros.findIndex(r => r.evento_id === evento && r.id === Number(igual("id")) &&
            (!q.has("lista_id") || r.lista_id === Number(igual("lista_id"))) &&
            (!q.has("nome") || r.nome === igual("nome")));
          return Response.json(i < 0 ? [] : registros.splice(i, 1));
        }
        if (init.method === "PATCH") {
          assert.deepEqual(Object.keys(body), ["lista_id"]);
          const registro = registros.find(r => r.evento_id === evento && r.id === Number(igual("id")) &&
            r.nome === igual("nome") &&
            (r.lista_id === null ? q.get("lista_id") === "is.null" : r.lista_id === Number(igual("lista_id"))));
          if (!registro) return Response.json([]);
          Object.assign(registro, body);
          return Response.json([registro]);
        }
        assert.ok(!anonimo);
        assert.ok(Number.isSafeInteger(evento));
        assert.equal(q.get("order"), "id.desc");
        assert.equal(q.get("limit"), "1000");
        if (opcoes.erroLeitura && (!opcoes.segundaPagina || q.has("id"))) {
          return Response.json({ details: JSON.stringify(existente) }, { status: 400 });
        }
        const campos = q.get("select").split(",");
        const cursor = q.has("id") ? Number(igual("id")) : Infinity;
        return Response.json(registros.filter(r => r.evento_id === evento && r.id < cursor &&
          (!q.has("lista_id") || r.lista_id === Number(igual("lista_id"))))
          .sort((a, b) => b.id - a.id).slice(0, 1000)
          .map(r => Object.fromEntries(campos.map(k => [k, r[k]]))));
      } },
    });
    client.auth.getUser = async () => ({ data: { user: { id: "u" } } });
    return client;
  }

  const deps = {
    "next/server": { NextResponse: Response },
    "@/lib/supabase": { supabase: cliente(true) },
    "@/lib/supabaseAdmin": { supabaseAdmin: cliente(false) },
    "@/lib/roles": carregar("lib/roles.ts"),
    "@/lib/auditoria": { registrarAuditLog: async log => auditoria.push(log) },
    "@/lib/participantes": nomes,
    "@/lib/inteligencia": { classificarParticipante: () => ({}) },
  };
  deps["@/lib/cadastroParticipantes"] = carregar("lib/cadastroParticipantes.ts", deps);
  async function enviar(body, publica = false, metodo = body.modo === "remover" ? "DELETE" : "POST") {
    const rota = publica ? "app/api/participantes/publico/route.ts" : "app/api/participantes/route.ts";
    const resultado = await carregar(rota, deps)[metodo](new Request("https://teste.invalid", {
      method: metodo, headers: publica ? {} : { authorization: "Bearer teste" }, body: JSON.stringify(body),
    }));
    return { status: resultado.status, body: await resultado.json() };
  }
  return { registros, auditoria, enviar, operacoes };
}

for (const vip of [true, false]) {
  test("público " + (vip ? "VIP" : "simples") + " recebe só a mensagem genérica", async () => {
    const { enviar, registros } = ambiente({ vip });
    const res = await enviar({ ...publico, celular: "123", role: "super_admin" }, true);
    assert.deepEqual(res, { status: 409, body: { error: "O participante já está cadastrado neste evento." } });
    assert.deepEqual(registros, [existente]);
  });
}

test("lista privada, vínculo ausente e destino de outro evento impedem cadastro", async () => {
  assert.equal((await ambiente({ privada: true }).enviar(publico, true)).status, 404);
  assert.equal((await ambiente({ negado: true }).enviar(cadastro)).status, 403);
  assert.equal((await ambiente().enviar({ ...cadastro, listaId: 3 })).status, 404);
});
test("erro de leitura impede escrita em ambos os caminhos e não expõe dados", async () => {
  const { enviar, operacoes } = ambiente({ erroLeitura: true });
  assert.equal((await enviar(cadastro)).status, 500);
  const resposta = await enviar(publico, true);
  assert.equal(resposta.status, 500);
  assert.deepEqual(resposta.body, { error: "Não foi possível concluir o cadastro. Confira os dados e tente novamente." });
  assert.deepEqual(operacoes, ["GET", "GET"]);
});
test("nomes invisíveis não são gravados em nenhum formulário", async () => {
  const { enviar, operacoes } = ambiente();
  assert.equal((await enviar({ ...cadastro, participante: { nome: "\u200b " } })).status, 400);
  assert.equal((await enviar({ ...publico, nomes: ["\u00ad"] }, true)).status, 400);
  assert.deepEqual(operacoes, []);
});

for (const role of ["staff", "produtor", "platform_owner"]) {
  test(role + " recebe aviso sem identificadores e não resolve conflitos", async () => {
    const { enviar, auditoria, registros } = ambiente({ role });
    const mensagem = "João da Silva já consta na lista Antiga.";
    assert.deepEqual(await enviar(cadastro), { status: 409, body: { error: mensagem, duplicidades: [{ mensagem }] } });
    for (const acao of [mover, remover]) assert.equal((await enviar({ ...acao, role: "super_admin" })).status, 403);
    assert.deepEqual(registros, [existente]);
    assert.equal(auditoria.length, 0);
  });
}

test("super_admin move uma vez sem alterar dados pessoais, observações ou check-in", async () => {
  const { enviar, registros, auditoria } = ambiente({ role: "super_admin" });
  const aviso = await enviar(cadastro);
  assert.equal(aviso.body.error, "João da Silva já consta na lista Antiga. O que deseja fazer?");
  assert.equal(aviso.body.duplicidades[0].participanteId, existente.id);
  assert.equal((await enviar({ ...mover, listaId: 3 })).status, 404);
  assert.equal((await enviar(mover)).status, 200);
  assert.equal((await enviar(mover)).status, 409);
  assert.deepEqual(registros, [{ ...existente, lista_id: 2 }]);
  assert.deepEqual(auditoria.map(a => a.acao), ["participante_transferido"]);
  assert.deepEqual(auditoria[0].dadosAnteriores, { lista_id: 1 });
  assert.deepEqual(auditoria[0].dadosNovos, { lista_id: 2 });
});
test("super_admin só exclui após confirmação, libera o nome e preserva a auditoria", async () => {
  const { enviar, registros, auditoria, operacoes } = ambiente({ role: "super_admin" });
  for (const confirmar of [false, undefined, "true"]) {
    assert.equal((await enviar({ ...remover, confirmar })).status, 400);
  }
  assert.equal((await enviar(remover, false, "POST")).status, 400);
  assert.deepEqual(registros, [existente]);
  assert.equal((await enviar(remover)).status, 200);
  assert.deepEqual(operacoes, ["DELETE"]);
  assert.deepEqual(registros, []);
  assert.equal((await enviar(remover)).status, 409);
  assert.equal(auditoria.length, 1);
  assert.equal(auditoria[0].acao, "participante_excluido");
  assert.equal(auditoria[0].dadosAnteriores.contexto, "duplicidade");
  assert.equal(auditoria[0].participanteId, 81);
  assert.equal(auditoria[0].eventoId, 7);
  assert.equal(auditoria[0].listaId, 1);
  assert.equal((await enviar(cadastro)).status, 200);
  assert.equal(registros.length, 1);
  assert.equal(registros[0].lista_id, 2);
  assert.notEqual(registros[0].id, existente.id);
  assert.equal(registros[0].presente, false);
});
test("confirmação antiga não exclui depois de transferência, renomeação ou troca de evento", async () => {
  const { enviar, registros, auditoria } = ambiente({ role: "super_admin" });
  assert.equal((await enviar({ ...remover, eventoId: 8 })).status, 409);
  assert.equal((await enviar({ ...remover, nome: "outro nome" })).status, 409);
  assert.equal((await enviar(mover)).status, 200);
  assert.equal((await enviar(remover)).status, 409);
  assert.deepEqual(registros, [{ ...existente, lista_id: 2 }]);
  assert.deepEqual(auditoria.map(a => a.acao), ["participante_transferido"]);
});
test("uma confirmação antiga não exclui o recadastro na mesma lista", async () => {
  const { enviar, registros, auditoria } = ambiente({ role: "super_admin" });
  assert.equal((await enviar(remover)).status, 200);
  assert.equal((await enviar({ ...cadastro, listaId: 1, participante: { nome: existente.nome } })).status, 200);
  const novo = { ...registros[0] };
  assert.notEqual(novo.id, remover.participanteId);
  assert.equal(novo.lista_id, remover.origemId);
  assert.equal(novo.nome_normalizado, chave(remover.nome));
  assert.equal((await enviar(remover)).status, 409);
  assert.deepEqual(registros, [novo]);
  assert.equal(auditoria.filter(log => log.acao === "participante_excluido").length, 1);
});
test("falha de exclusão mantém o vínculo e não registra sucesso", async () => {
  const { enviar, registros, auditoria } = ambiente({ role: "super_admin", erroExclusao: true });
  assert.equal((await enviar(remover)).status, 400);
  assert.deepEqual(registros, [existente]);
  assert.deepEqual(auditoria, []);
});
test("a tela só envia DELETE depois da confirmação explícita do evento e participante", async () => {
  const tela = fs.readFileSync("app/admin/eventos/[slug]/listas/[listaId]/page.tsx", "utf8");
  const trecho = tela.slice(tela.indexOf("async function resolverDuplicidade"), tela.indexOf("async function importarParticipantesSimples"));
  const js = ts.transpileModule(trecho, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const requisicoes = [];
  let confirmar = false;
  const escopo = {
    evento: { id: 7, nome: "Festa" }, lista: { id: 2 }, roleUsuario: "super_admin", resolvendo: false,
    window: { confirm: aviso => {
      assert.match(aviso, /João da Silva.*Festa.*check-in/);
      return confirmar;
    } },
    supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "teste" } } }) } },
    fetch: async (url, init) => {
      requisicoes.push({ url, metodo: init.method, ...JSON.parse(init.body) });
      return Response.json({ success: true });
    },
    setResolvendo() {}, setDuplicidades() {}, setErroCadastro() {}, setMensagemCadastro() {},
    carregarParticipantes() {},
  };
  const resolver = new Function(...Object.keys(escopo), js + "\nreturn resolverDuplicidade;")(...Object.values(escopo));
  const item = { nome: existente.nome, lista: "Antiga", participanteId: 81, origemId: 1 };
  await resolver(item, "remover");
  assert.deepEqual(requisicoes, []);
  confirmar = true;
  await resolver(item, "remover");
  assert.deepEqual(requisicoes, [{ url: "/api/participantes", metodo: "DELETE", ...remover }]);
});
test("exclusão comum mantém autorização anterior sem aceitar contexto incompleto", async () => {
  const ids = { participanteId: 81, eventoId: 7 };
  const { enviar, registros } = ambiente();
  assert.equal((await enviar({ ...ids, confirmar: true }, false, "DELETE")).status, 403);
  assert.equal((await ambiente({ negado: true }).enviar(ids, false, "DELETE")).status, 403);
  assert.equal((await enviar(ids, false, "DELETE")).status, 200);
  assert.deepEqual(registros, []);
});
test("público cadastra novamente sem receber dados internos ou recuperar presença antiga", async () => {
  const { enviar, registros } = ambiente({ role: "super_admin" });
  assert.equal((await enviar(remover)).status, 200);
  assert.deepEqual(await enviar(publico, true), { status: 200, body: { inseridos: 1 } });
  assert.equal(registros[0].lista_id, 2);
  assert.notEqual(registros[0].id, existente.id);
  assert.equal(registros[0].presente, false);
});
test("negativa de INSERT anônimo permanece bloqueada, sem detalhes nem nova tentativa privilegiada", async () => {
  const { enviar, registros, operacoes } = ambiente({ semPermissao: true, vazio: true });
  assert.deepEqual(await enviar(publico, true), {
    status: 400, body: { error: "Não foi possível concluir o cadastro. Confira os dados e tente novamente." },
  });
  assert.deepEqual(registros, []);
  assert.deepEqual(operacoes, ["GET", "POST"]);
});
test("mesma pessoa pode se cadastrar em outro evento", async () => {
  const { enviar, registros } = ambiente();
  assert.equal((await enviar({ ...cadastro, eventoId: 8, listaId: 3 })).status, 200);
  assert.deepEqual(registros.map(r => r.evento_id), [7, 8]);
});
test("lote preserva primeira grafia, detecta repetição e conflito entre listas em conjunto", async () => {
  const { enviar, operacoes, registros } = ambiente();
  const res = await enviar({ ...cadastro, modo: "bulk", nomes: ["Ana Érica", "ANA  ERICA", "Joao da Silva", "Lia Sá"] });
  assert.equal(res.body.inseridos, 2);
  assert.equal(res.body.ignorados, 2);
  assert.deepEqual(res.body.repetidos, ["ANA ERICA"]);
  assert.deepEqual(res.body.duplicidades, [{ mensagem: "João da Silva já consta na lista Antiga." }]);
  assert.deepEqual(operacoes, ["GET", "POST"]);
  assert.deepEqual(registros.map(p => p.nome), ["João da Silva", "Ana Érica", "Lia Sá"]);
});
test("lote público não grava parcialmente nem expõe a lista em conflito", async () => {
  const { enviar, registros } = ambiente();
  const res = await enviar({ ...publico, nomes: ["Nova Pessoa", "Joao da Silva"] }, true);
  assert.deepEqual(res.body, { error: "O participante já está cadastrado neste evento." });
  assert.deepEqual(registros, [existente]);
});
for (const viaPublica of [false, true]) {
  test("concorrência local entre listas distintas " + (viaPublica ? "público e admin" : "dois admins"), async () => {
    const { enviar, registros } = ambiente({ vazio: true });
    const [a, b] = await Promise.all([
      enviar({ ...cadastro, listaId: 1, participante: { nome: "João da Silva" } }),
      enviar(viaPublica ? publico : cadastro, viaPublica),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(registros.length, 1);
    assert.equal(registros[0].nome_normalizado, "joao da silva");
  });
}

test("conflito no índice legado por lista mantém o cadastro e permite identificar a duplicidade", async () => {
  const { enviar, operacoes, registros, auditoria } = ambiente({ vazio: true, indiceAntigo: true });
  const resultado = await enviar({ ...cadastro, listaId: 1 });
  assert.equal(resultado.status, 409);
  assert.equal(resultado.body.error, "João da Silva já consta na lista Antiga.");
  assert.deepEqual(operacoes, ["GET", "POST", "GET"]);
  assert.deepEqual(registros, [existente]);
  assert.deepEqual(auditoria, []);
});

test("duzentas linhas sem conflito usam uma escrita e conflitos são consultados em blocos", async () => {
  const { enviar, registros, operacoes } = ambiente({ vazio: true });
  const entrada = Array.from({ length: 200 }, (_, i) =>
    "Nome " + String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26));
  const lote = { modo: "bulk", nomes: entrada, eventoId: 7, listaId: 1 };
  assert.equal((await enviar(lote)).body.inseridos, 200);
  assert.deepEqual(operacoes, ["GET", "POST"]);
  const retorno = await enviar({ ...lote, listaId: 2 });
  assert.equal(retorno.body.duplicidades.length, 200);
  assert.deepEqual(operacoes, ["GET", "POST", "GET"]);
  assert.equal(registros.length, 200);
});

test("chaves históricas nulas ou divergentes não ocultam nomes nas demais listas", async () => {
  const { enviar, registros, auditoria } = ambiente({ role: "super_admin" });
  registros[0].nome_normalizado = null;
  registros.push({ ...existente, id: 82, lista_id: 2, nome: "João  da SILVA", nome_normalizado: "incorreta" });
  const antes = registros.map(p => ({ ...p }));
  const pedido = { ...cadastro, participante: { nome: "Joaoda\u00a0SILVA" } };
  const resposta = await enviar(pedido);
  assert.equal(resposta.status, 409);
  assert.deepEqual(resposta.body.duplicidades.map(p => p.lista).sort(), ["Antiga", "Nova"]);
  assert.ok(resposta.body.duplicidades.every(p => !p.podeMover));
  assert.equal((await enviar(mover)).status, 409);
  assert.deepEqual(registros, antes);
  assert.deepEqual(auditoria, []);
  assert.deepEqual((await enviar(publico, true)).body, { error: "O participante já está cadastrado neste evento." });
  const lote = await enviar({ ...cadastro, modo: "bulk", nomes: ["João da Silva", "Outra Pessoa"] });
  assert.equal(lote.body.ignorados, 1);
  assert.equal(lote.body.inseridos, 1);
  assert.equal(lote.body.duplicidades.length, 2);
});

test("super_admin pode escolher um registro legado sem alterar a chave armazenada", async () => {
  const { enviar, registros } = ambiente({ role: "super_admin" });
  registros[0].nome_normalizado = "legado";
  assert.equal((await enviar(mover)).status, 200);
  assert.deepEqual(registros, [{ ...existente, nome_normalizado: "legado", lista_id: 2 }]);
  assert.equal((await enviar({ ...remover, origemId: 2 })).status, 200);
  assert.deepEqual(registros, []);
});

test("conflito depois da segunda página respeita evento e privacidade", async () => {
  const { enviar, registros, operacoes } = ambiente();
  for (let id = 100; id < 2100; id++) registros.push({ ...existente, id, nome: "Outro " + id });
  const resposta = await enviar(cadastro);
  assert.equal(resposta.status, 409);
  assert.deepEqual(resposta.body.duplicidades, [{ mensagem: "João da Silva já consta na lista Antiga." }]);
  assert.deepEqual(await enviar(publico, true), {
    status: 409, body: { error: "O participante já está cadastrado neste evento." },
  });
  assert.deepEqual(operacoes, Array(6).fill("GET"));
});

test("falha na segunda página não autoriza inserção parcial", async () => {
  const { enviar, registros, operacoes } = ambiente({ erroLeitura: true, segundaPagina: true });
  for (let id = 100; id < 1100; id++) registros.push({ ...existente, id, nome: "Outro " + id });
  assert.equal((await enviar(cadastro)).status, 500);
  assert.deepEqual(operacoes, ["GET", "GET"]);
  assert.equal(registros.length, 1001);
});

test("colisão pública durante INSERT não repassa os detalhes do banco", async () => {
  const { enviar, operacoes } = ambiente({ vazio: true, indiceAntigo: true });
  assert.deepEqual(await enviar({ ...publico, listaSlug: "antiga" }, true), {
    status: 409, body: { error: "O participante já está cadastrado neste evento." },
  });
  assert.deepEqual(operacoes, ["GET", "POST"]);
});
