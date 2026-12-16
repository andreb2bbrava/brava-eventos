import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { classificarParticipante } from "@/lib/inteligencia";
import { chaveDuplicidade, limparNomeParticipante, normalizarNomeParticipante } from "@/lib/participantes";

export type Duplicidade = {
  mensagem: string;
  nome?: string;
  lista?: string;
  participanteId?: number;
  origemId?: number;
  podeMover?: boolean;
};

type Registro = { id: number; nome: string; lista_id: number };
type Conflitos = Map<string, Registro[]>;

export function prepararNomes(entrada: unknown[]) {
  const nomes = new Map<string, string>();
  const repetidos: string[] = [];
  for (const valor of entrada) {
    const nome = limparNomeParticipante(valor);
    const chave = chaveDuplicidade(nome);
    if (!chave || !/\p{L}/u.test(chave)) return null;
    if (nomes.has(chave)) repetidos.push(nome);
    else nomes.set(chave, nome);
  }
  return nomes.size ? { nomes, repetidos } : null;
}

export function montarParticipante(eventoId: number, listaId: number, nome: string) {
  const c = classificarParticipante(nome);
  return {
    evento_id: eventoId, lista_id: listaId, nome, nome_normalizado: normalizarNomeParticipante(nome),
    sexo_estimado: c.sexoEstimado, confianca_sexo: c.confiancaSexo,
    metodo_classificacao: c.metodoClassificacao, motor_inteligencia: c.motorInteligencia,
    versao_motor: c.versaoMotor, classificado_em: c.classificadoEm, presente: false,
  };
}

// Serializa somente nomes coincidentes dentro desta instância. Não há trava distribuída.
const pendentes = new Map<string, Promise<void>>();

export async function comReservaLocal<T>(eventoId: number, chaves: Iterable<string>, executar: () => Promise<T>) {
  const ids = [...chaves].map(chave => eventoId + ":" + chave);
  const anteriores = new Set(ids.map(id => pendentes.get(id)));
  let liberar!: () => void;
  const atual = new Promise<void>(resolve => { liberar = resolve; });
  for (const id of ids) pendentes.set(id, atual);
  try {
    await Promise.all(anteriores);
    return await executar();
  } finally {
    liberar();
    for (const id of ids) if (pendentes.get(id) === atual) pendentes.delete(id);
  }
}

// Há chaves históricas divergentes. Comparar o nome real uma vez por página e lote.
// No público basta constatar a primeira ocorrência, sem consultar nomes de listas.
export async function buscarConflitos(
  eventoId: number, chaves: Iterable<string>, opcoes: { publico?: boolean; destinoId?: number } = {}
) {
  const procurados = new Set(chaves);
  const conflitos: Conflitos = new Map();
  const limite = 1000;
  let cursor: number | undefined;
  while (true) {
    const consulta = supabaseAdmin.from("participantes")
      .select(opcoes.publico ? "id,nome" : "id,nome,lista_id")
      .eq("evento_id", eventoId).order("id", { ascending: false }).limit(limite);
    if (opcoes.destinoId !== undefined) consulta.eq("lista_id", opcoes.destinoId);
    if (cursor !== undefined) consulta.lt("id", cursor);
    const { data, error } = await consulta;
    if (error || !data) throw new Error("Falha ao conferir os participantes do evento.");
    const pagina = data as unknown as Registro[];
    for (const registro of pagina) {
      const chave = chaveDuplicidade(registro.nome);
      if (!procurados.has(chave)) continue;
      const grupo = conflitos.get(chave) ?? [];
      grupo.push(registro);
      conflitos.set(chave, grupo);
      if (opcoes.publico || opcoes.destinoId !== undefined) return conflitos;
    }
    if (pagina.length < limite) return conflitos;
    const proximo = Number(pagina[pagina.length - 1].id);
    if (!Number.isSafeInteger(proximo) || (cursor !== undefined && proximo >= cursor)) {
      throw new Error("Paginação de participantes inválida.");
    }
    cursor = proximo;
  }
}

export async function duplicidadesAdministrativas(
  eventoId: number, listaId: number, conflitos: Conflitos, superAdmin: boolean
) {
  const ids = [...new Set([...conflitos.values()].flat().map(p => p.lista_id))];
  const listas = new Map<number, string>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabaseAdmin.from("listas_evento")
      .select("id,nome").eq("evento_id", eventoId).in("id", ids.slice(i, i + 100));
    if (error) throw new Error("Falha ao consultar listas.");
    for (const lista of data) listas.set(lista.id, lista.nome);
  }
  const avisos: Duplicidade[] = [];
  for (const grupo of conflitos.values()) {
    const destinoOcupado = grupo.some(p => p.lista_id === listaId);
    for (const p of grupo) {
      const lista = listas.get(p.lista_id);
      const mensagem = lista ? `${p.nome} já consta na lista ${lista}.` : `${p.nome} já está cadastrado neste evento.`;
      avisos.push(superAdmin && lista ? {
        mensagem: mensagem + " O que deseja fazer?",
        nome: p.nome, lista, participanteId: p.id, origemId: p.lista_id, podeMover: !destinoOcupado,
      } : { mensagem });
    }
  }
  return avisos;
}
