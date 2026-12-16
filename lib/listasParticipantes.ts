export function normalizarTextoBusca(valor: unknown) {
  return String(valor || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export const compararNomes = new Intl.Collator("pt-BR", { sensitivity: "base" }).compare;

type Contato = { nome: unknown; whatsapp?: unknown };
const contatos = new WeakMap<Contato, [string, string]>();

// As telas substituem o objeto ao editar um participante.
export function correspondeBusca(participante: Contato, termo: string) {
  if (!termo) return true;
  let campos = contatos.get(participante);
  if (!campos) {
    campos = [normalizarTextoBusca(participante.nome), normalizarTextoBusca(participante.whatsapp)];
    contatos.set(participante, campos);
  }
  return campos[0].includes(termo) || campos[1].includes(termo);
}

export async function paginarParticipantes<T extends { id: number }>(
  buscar: (cursor: number | null, limite: number) => PromiseLike<{
    data: T[] | null;
    error: { message: string } | null;
  }>
) {
  const limite = 1000;
  const linhas: T[] = [];
  let cursor: number | null = null;
  while (true) {
    const { data, error } = await buscar(cursor, limite);
    if (error || !data) return { data: null, error: error ?? new Error("Resposta sem dados") };
    linhas.push(...data);
    if (data.length < limite) return { data: linhas, error: null };
    const proximo: number = Number(data[data.length - 1].id);
    if (!Number.isSafeInteger(proximo) || (cursor !== null && proximo >= cursor)) {
      return { data: null, error: new Error("Cursor de participantes invalido") };
    }
    cursor = proximo;
  }
}
