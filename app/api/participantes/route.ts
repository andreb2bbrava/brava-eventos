import { NextResponse } from "next/server";
import { chaveDuplicidade, erroEhDuplicidadeParticipante } from "@/lib/participantes";
import { registrarAuditLog } from "@/lib/auditoria";
import { prepararNomes, montarParticipante, buscarConflitos, comReservaLocal, duplicidadesAdministrativas } from "@/lib/cadastroParticipantes";
import { canManageParticipantsRole, isAdminRole, resolverRoleUsuario, type RoleUsuario } from "@/lib/roles";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

type UsuarioAutenticado = {
  id: string;
  role: RoleUsuario;
};

function obterToken(request: Request) {
  const authHeader = request.headers.get("authorization") || "";
  const [, token] = authHeader.split(" ");
  return token?.trim() || "";
}

async function autenticarUsuario(request: Request): Promise<{ ok: true; usuario: UsuarioAutenticado } | { ok: false; response: NextResponse }> {
  const token = obterToken(request);

  if (!token) {
    return { ok: false, response: NextResponse.json({ error: "Sessao invalida." }, { status: 401 }) };
  }

  const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(token);

  if (authError || !authData?.user?.id) {
    return { ok: false, response: NextResponse.json({ error: "Sessao invalida." }, { status: 401 }) };
  }

  const { data: usuarioData, error: usuarioError } = await supabaseAdmin
    .from("usuarios")
    .select("id, role")
    .eq("id", authData.user.id)
    .single();

  const role = resolverRoleUsuario(usuarioData?.role);

  if (usuarioError || !usuarioData?.id || !role) {
    return { ok: false, response: NextResponse.json({ error: "Usuario sem permissao." }, { status: 403 }) };
  }

  return {
    ok: true,
    usuario: {
      id: usuarioData.id,
      role,
    },
  };
}

async function validarAcessoEvento(usuario: UsuarioAutenticado, eventoId: number) {
  if (isAdminRole(usuario.role)) {
    return true;
  }

  if (usuario.role === "produtor") {
    const { data } = await supabaseAdmin
      .from("evento_produtores")
      .select("id")
      .eq("evento_id", eventoId)
      .eq("usuario_id", usuario.id)
      .maybeSingle();

    return !!data;
  }

  const { data } = await supabaseAdmin
    .from("evento_staff")
    .select("id")
    .eq("evento_id", eventoId)
    .eq("usuario_id", usuario.id)
    .maybeSingle();

  return !!data;
}

async function buscarEventoResumo(eventoId: number) {
  const { data } = await supabaseAdmin.from("eventos").select("id, nome").eq("id", eventoId).maybeSingle();
  return data;
}

export async function POST(request: Request) {
  try {
    const authResult = await autenticarUsuario(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    if (!canManageParticipantsRole(authResult.usuario.role)) {
      return NextResponse.json({ error: "Usuario sem permissao para cadastrar participantes." }, { status: 403 });
    }

    const body = await request.json();
    const { modo, participante } = body;
    const eventoId = Number(body.eventoId);
    const listaId = Number(body.listaId);
    const usuario = authResult.usuario;
    const superAdmin = usuario.role === "super_admin";
    if (!Number.isSafeInteger(eventoId) || !Number.isSafeInteger(listaId) || eventoId < 1 || listaId < 1) {
      return NextResponse.json({ error: "Evento ou lista inválidos." }, { status: 400 });
    }
    if (!(await validarAcessoEvento(usuario, eventoId))) {
      return NextResponse.json({ error: "Você não possui acesso a este evento." }, { status: 403 });
    }
    if (modo === "mover") {
      if (!superAdmin) return NextResponse.json({ error: "Ação restrita ao super_admin." }, { status: 403 });
    } else if (modo !== "single" && modo !== "bulk") {
      return NextResponse.json({ error: "Operação inválida." }, { status: 400 });
    }
    const { data: destino, error: erroLista } = await supabaseAdmin.from("listas_evento")
      .select("id").eq("id", listaId).eq("evento_id", eventoId).maybeSingle();
    if (erroLista || !destino) return NextResponse.json({ error: "Lista indisponível neste evento." }, { status: 404 });

    if (modo === "mover") {
      const { participanteId, origemId, nome } = body;
      if (!Number.isSafeInteger(participanteId) || typeof nome !== "string" || !chaveDuplicidade(nome) ||
          !Number.isSafeInteger(origemId) || origemId === listaId) {
        return NextResponse.json({ error: "Transferência inválida." }, { status: 400 });
      }
      const chave = chaveDuplicidade(nome);
      return await comReservaLocal(eventoId, [chave], async () => {
        const conflito = await buscarConflitos(eventoId, [chave], { destinoId: listaId });
        if (conflito.size) {
          return NextResponse.json({ error: "Este nome já consta na lista de destino." }, { status: 409 });
        }
        const { data: alterado, error } = await supabaseAdmin.from("participantes")
          .update({ lista_id: listaId })
          .eq("id", participanteId).eq("evento_id", eventoId)
          .eq("nome", nome).eq("lista_id", origemId).select("id,nome").maybeSingle();
        if (error || !alterado) {
          return NextResponse.json({ error: "Não foi possível alterar a lista. Confira o cadastro atual." }, { status: 409 });
        }
        await registrarAuditLog({
          acao: "participante_transferido",
          entidade: "participante", entidadeId: String(participanteId), eventoId,
          listaId, participanteId,
          descricao: `Transferiu ${alterado.nome} para outra lista.`,
          dadosAnteriores: { lista_id: origemId }, dadosNovos: { lista_id: listaId },
        }, { request });
        return NextResponse.json({ success: true });
      });
    }

    const individual = modo === "single";
    const entrada = individual ? [participante?.nome] : body.nomes;
    if (!Array.isArray(entrada) || entrada.length > 200) {
      return NextResponse.json({ error: "Envie até 200 nomes por lote." }, { status: 400 });
    }
    const lote = prepararNomes(entrada);
    if (!lote) return NextResponse.json({ error: "Informe nomes válidos." }, { status: 400 });

    return await comReservaLocal(eventoId, lote.nomes.keys(), async () => {
      // Uma colisão no índice existente por lista aborta a escrita do lote inteiro.
      // Reconsultar uma vez para separar o conflito dos demais nomes.
      for (let tentativa = 0; tentativa < 2; tentativa++) {
        const conflitos = await buscarConflitos(eventoId, lote.nomes.keys());
        const duplicidades = await duplicidadesAdministrativas(eventoId, listaId, conflitos, superAdmin);
        if (individual && duplicidades.length) {
          return NextResponse.json({ error: duplicidades[0].mensagem, duplicidades }, { status: 409 });
        }
        const payload = [...lote.nomes].filter(([chave]) => !conflitos.has(chave)).map(([, nome]) => ({
          ...montarParticipante(eventoId, listaId, nome),
          ...(individual ? {
            whatsapp: String(participante.whatsapp ?? "").trim() || null,
            email: String(participante.email ?? "").trim() || null,
          } : {}),
        }));
        if (payload.length) {
          const { data, error } = await supabaseAdmin.from("participantes").insert(payload)
            .select("id,nome,whatsapp,email,presente,entrada_confirmada_em");
          if (erroEhDuplicidadeParticipante(error)) continue;
          if (error || !data?.length) {
            return NextResponse.json({ error: "Não foi possível cadastrar os participantes." }, { status: 400 });
          }
          const novo = data[0];
          await registrarAuditLog({
            acao: individual ? "participante_adicionado" : "importacao_massa_participantes",
            entidade: "participante", eventoId, listaId,
            ...(individual ? { entidadeId: String(novo.id), participanteId: novo.id } : {}),
            descricao: individual ? `Adicionou o participante ${novo.nome}.` : `Adicionou ${data.length} participantes em massa.`,
            dadosNovos: individual ? { nome: novo.nome, whatsapp: novo.whatsapp, email: novo.email } :
              { quantidade_inserida: data.length, quantidade_ignorada: entrada.length - data.length },
          }, { request });
          if (individual) return NextResponse.json({ success: true, participante: novo });
        }
        return NextResponse.json({
          success: true, inseridos: payload.length, ignorados: entrada.length - payload.length,
          repetidos: lote.repetidos, duplicidades,
        });
      }
      return NextResponse.json({ error: "Conflito de cadastro na lista. Confira os nomes e tente novamente." }, { status: 409 });
    });
  } catch {
    return NextResponse.json({ error: "Erro interno ao cadastrar participantes." }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const authResult = await autenticarUsuario(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    if (!canManageParticipantsRole(authResult.usuario.role)) {
      return NextResponse.json({ error: "Usuario sem permissao para atualizar participantes." }, { status: 403 });
    }

    const body = (await request.json()) as {
      participanteId?: number;
      eventoId?: number;
      action?: "checkin" | "undo-checkin";
    };

    const participanteId = Number(body?.participanteId);
    const eventoId = Number(body?.eventoId);
    const action = body?.action;

    if (!Number.isFinite(participanteId) || !Number.isFinite(eventoId) || (action !== "checkin" && action !== "undo-checkin")) {
      return NextResponse.json({ error: "Dados invalidos para atualizar participante." }, { status: 400 });
    }

    const autorizado = await validarAcessoEvento(authResult.usuario, eventoId);
    if (!autorizado) {
      return NextResponse.json({ error: "Voce nao possui acesso a este evento." }, { status: 403 });
    }

    const updatePayload =
      action === "checkin"
        ? {
            presente: true,
            entrada_confirmada_em: new Date().toISOString(),
          }
        : {
            presente: false,
            entrada_confirmada_em: null,
          };

    const atualizacao = supabaseAdmin
      .from("participantes")
      .update(updatePayload)
      .eq("id", participanteId)
      .eq("evento_id", eventoId);

    // A condição faz parte do UPDATE. Registros antigos com presença nula são pendentes.
    const transicao = action === "checkin"
      ? atualizacao.or("presente.eq.false,presente.is.null")
      : atualizacao.eq("presente", true);

    const { data: participanteAtualizado, error: updateError } = await transicao
      .select("id, nome, lista_id, presente, entrada_confirmada_em")
      .maybeSingle();

    if (updateError) {
      return NextResponse.json({ error: "Nao foi possivel atualizar o check-in." }, { status: 400 });
    }

    if (!participanteAtualizado) {
      const { data: atual, error } = await supabaseAdmin
        .from("participantes")
        .select("id, presente, entrada_confirmada_em")
        .eq("id", participanteId)
        .eq("evento_id", eventoId)
        .maybeSingle();

      if (error) {
        return NextResponse.json({ error: "Não foi possível consultar a presença atual." }, { status: 500 });
      }
      if (!atual) {
        return NextResponse.json({ error: "Participante nao encontrado neste evento." }, { status: 404 });
      }

      const presente = atual.presente === true;
      const mensagem = presente !== (action === "checkin")
        ? "A presença mudou novamente. Confira o estado atualizado."
        : presente
          ? "A entrada já foi registrada. O horário original foi mantido."
          : "O participante já está sem check-in.";
      return NextResponse.json(
        { error: mensagem, participante: { ...atual, presente } },
        { status: 409 }
      );
    }

    const { lista_id, ...participante } = participanteAtualizado;
    const evento = await buscarEventoResumo(eventoId);

    await registrarAuditLog(
      {
        acao: action === "checkin" ? "checkin_realizado" : "checkin_desfeito",
        entidade: "participante",
        entidadeId: String(participanteId),
        eventoId,
        listaId: lista_id || null,
        participanteId,
        descricao:
          action === "checkin"
            ? `Realizou check-in de ${participante.nome}${evento?.nome ? ` no evento ${evento.nome}.` : "."}`
            : `Desfez o check-in de ${participante.nome}${evento?.nome ? ` no evento ${evento.nome}.` : "."}`,
        dadosAnteriores: {
          presente: action !== "checkin",
        },
        dadosNovos: {
          presente: action === "checkin",
        },
      },
      { request }
    );

    return NextResponse.json({
      success: true,
      participante,
    });
  } catch {
    return NextResponse.json({ error: "Erro interno ao atualizar participante." }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const authResult = await autenticarUsuario(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    if (!canManageParticipantsRole(authResult.usuario.role)) {
      return NextResponse.json({ error: "Usuario sem permissao para excluir participantes." }, { status: 403 });
    }

    const body = await request.json();
    const participanteId = Number(body?.participanteId);
    const eventoId = Number(body?.eventoId);
    if (!Number.isSafeInteger(participanteId) || participanteId < 1 ||
        !Number.isSafeInteger(eventoId) || eventoId < 1) {
      return NextResponse.json({ error: "Dados invalidos para excluir participante." }, { status: 400 });
    }

    // O DELETE comum recebe apenas os dois IDs. Um contexto incompleto nunca
    // deve converter a resolução de duplicidade em exclusão comum.
    const duplicidade = ["modo", "origemId", "nome", "chave", "confirmar", "listaId"].some(campo => campo in body);
    if (duplicidade && authResult.usuario.role !== "super_admin") {
      return NextResponse.json({ error: "Ação restrita ao super_admin." }, { status: 403 });
    }
    if (duplicidade && (body.modo !== "remover" || body.confirmar !== true ||
        !Number.isSafeInteger(body.origemId) || body.origemId < 1 ||
        typeof body.nome !== "string" || !body.nome.trim())) {
      return NextResponse.json({ error: "Exclusão não confirmada ou cadastro inválido." }, { status: 400 });
    }
    if (!(await validarAcessoEvento(authResult.usuario, eventoId))) {
      return NextResponse.json({ error: "Voce nao possui acesso a este evento." }, { status: 403 });
    }

    const exclusao = supabaseAdmin.from("participantes").delete()
      .eq("id", participanteId).eq("evento_id", eventoId);
    if (duplicidade) {
      exclusao.eq("lista_id", body.origemId).eq("nome", body.nome);
    }
    const { data: participante, error: deleteError } = await exclusao
      .select("id,nome,lista_id").maybeSingle();
    if (deleteError) {
      return NextResponse.json({ error: "Nao foi possivel excluir participante." }, { status: 400 });
    }
    if (!participante) {
      return duplicidade
        ? NextResponse.json({ error: "O cadastro mudou ou já foi excluído. Confira a lista." }, { status: 409 })
        : NextResponse.json({ error: "Participante nao encontrado neste evento." }, { status: 404 });
    }

    const evento = await buscarEventoResumo(eventoId);

    await registrarAuditLog(
      {
        acao: "participante_excluido",
        entidade: "participante",
        entidadeId: String(participanteId),
        eventoId,
        listaId: participante.lista_id || null,
        participanteId,
        descricao: `Excluiu o participante ${participante.nome}${evento?.nome ? ` do evento ${evento.nome}.` : "."}`,
        dadosAnteriores: {
          nome: participante.nome,
          ...(duplicidade ? { lista_id: participante.lista_id, contexto: "duplicidade" } : {}),
        },
      },
      { request }
    );

    return NextResponse.json({
      success: true,
      participante: {
        id: participante.id,
        nome: participante.nome,
      },
    });
  } catch {
    return NextResponse.json({ error: "Erro interno ao excluir participante." }, { status: 500 });
  }
}
