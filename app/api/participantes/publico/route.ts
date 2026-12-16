import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { erroEhDuplicidadeParticipante } from "@/lib/participantes";
import { prepararNomes, montarParticipante, comReservaLocal, buscarConflitos } from "@/lib/cadastroParticipantes";

const duplicado = () =>
  NextResponse.json({ error: "O participante já está cadastrado neste evento." }, { status: 409 });

const falha = (status: number) =>
  NextResponse.json({ error: "Não foi possível concluir o cadastro. Confira os dados e tente novamente." }, { status });

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { slug, listaSlug, nomes } = body;
    if (typeof slug !== "string" || typeof listaSlug !== "string" ||
        !Array.isArray(nomes) || nomes.length > 30) return falha(400);
    const lote = prepararNomes(nomes);
    if (!lote) return falha(400);

    // A leitura da lista e a escrita pública continuam sob o cliente anônimo e as policies existentes.
    const { data: evento } = await supabase.from("eventos").select("id")
      .eq("slug", slug).eq("ativo", true).order("id", { ascending: false }).limit(1).maybeSingle();
    if (!evento) return falha(404);
    const { data: lista } = await supabase.from("listas_evento").select("id,tipo_lista,tipo_visibilidade")
      .eq("evento_id", evento.id).eq("slug", listaSlug).eq("ativa", true)
      .order("id", { ascending: false }).limit(1).maybeSingle();
    const acesso = String(lista?.tipo_visibilidade ?? "").normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!lista || !["publica", "lista publica"].includes(acesso)) return falha(404);

    const vip = lista.tipo_lista === "vip";
    const telefone = typeof body.celular === "string" ? body.celular.trim() : "";
    if (vip && (nomes.length !== 1 || !telefone)) return falha(400);
    return await comReservaLocal(evento.id, lote.nomes.keys(), async () => {
      const conflitos = await buscarConflitos(evento.id, lote.nomes.keys(), { publico: true });
      if (conflitos.size) return duplicado();
      const payload = [...lote.nomes.values()].map(nome => ({
        ...montarParticipante(evento.id, lista.id, nome),
        ...(vip ? {
          telefone, whatsapp: telefone,
          email: String(body.email ?? "").trim() || null,
          data_nascimento: String(body.dataNascimento ?? "").trim() || null,
          sexo: String(body.sexo ?? "").trim() || null,
        } : {}),
      }));
      const { error } = await supabase.from("participantes").insert(payload);
      if (!error) return NextResponse.json({ inseridos: payload.length });
      return erroEhDuplicidadeParticipante(error) ? duplicado() : falha(400);
    });
  } catch {
    return falha(500);
  }
}
