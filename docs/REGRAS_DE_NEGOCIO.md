# Brava Listas — duplicidades no cadastro

Base da entrega de performance publicada: `daab28e`. Esta versão utiliza a estrutura existente do Supabase. Não aplicar o pacote de migration ou RPC da proposta arquivada.

## Comparação no evento

A conferência considera todas as listas do evento informado e autorizado. Usa o nome original porque há chaves históricas divergentes. Para comparar, remove acentos, cedilha, espaços, tabulações, espaços Unicode e caracteres invisíveis comuns, e ignora a caixa. Nomes como “João da Silva” e “JOAODASILVA” coincidem. Hífens e apóstrofos continuam significativos. O nome de exibição mantém a grafia e a chave de gravação mantém os espaços separadores usados no índice atual.

Cada lote administrativo tem até 200 entradas. A primeira grafia prevalece entre repetições do lote. O servidor importa os novos e apresenta todas as correspondências existentes, sem contar um mesmo nome solicitado várias vezes quando há múltiplas listas históricas. Nomes iguais podem ser homônimos. Não há exclusão ou mesclagem automática. Em dúvida, cancelar.

## Respostas e ações

- O formulário público simples ou VIP usa `POST /api/participantes/publico`. O evento e a lista precisam estar ativos e a lista precisa ser pública. A escrita usa o cliente anônimo. A leitura privilegiada de conferência ocorre no servidor e não devolve a linha encontrada. Em conflito, o lote público inteiro fica sem gravação e a resposta 409 contém apenas `{"error":"O participante já está cadastrado neste evento."}`.
- O fluxo administrativo valida sessão, papel, acesso ao evento e lista. Staff, produtor e platform_owner recebem o nome e a lista de cada ocorrência sem ações ou identificadores do cadastro no aviso.
- Somente super_admin pode resolver um conflito. Transferir altera somente a lista do ID escolhido e mantém presença, horário e demais dados. Uma ocorrência na própria lista de destino impede a transferência. Excluir exige confirmação explícita, exclui o cadastro daquele evento e libera o nome se nenhuma outra ocorrência persistir. Cancelar não envia mutação. As duas operações verificam evento, ID, lista de origem e grafia original. A auditoria recebe a ação após sucesso. As permissões do DELETE comum fora desse fluxo são preservadas.

## Limites para publicação

A consulta é paginada por ID decrescente em grupos de 1.000, sem leituras por nome. A rota pública para na primeira ocorrência. O custo de uma ausência cresce com o tamanho do evento. Uma falha de leitura interrompe o cadastro. O PATCH de check-in não participa dessa conferência.

O índice existente cobre apenas lista e nome normalizado. A aplicação ordena requisições com nomes coincidentes dentro da mesma instância. Entre instâncias independentes, abas antigas ou gravações diretas no banco, permanece uma janela para inserções simultâneas em listas distintas. A conferência na aplicação não garante unicidade transacional por evento. As permissões diretas do PostgREST também permanecem inalteradas. A mensagem genérica informa a existência do nome no evento.

## Verificação

Executar `node --test`, `npm.cmd run build` e `git diff --check`. Os testes usam dados fictícios e cliente Supabase com transporte local, simulando a unicidade existente por lista. Cobrem registros além de 1.000, chaves divergentes, permissões, privacidade, conflitos históricos múltiplos, colisão na escrita, concorrência em uma instância, transferência e exclusão explícita. Não validam a RLS ou concorrência distribuída em produção.
