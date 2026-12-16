# Brava Listas — revisão de performance e homologação

16/12/2026 · Base local `6364a03`

## Entrega independente

A entrega cobre busca, indicadores, paginação e controle de concorrência no check-in. Não exige SQL, migration, RPC nova ou alteração de RLS. Os cadastros e o fluxo de exclusão mantêm o comportamento de 6364a03. O desenvolvimento de unicidade por evento, o diagnóstico de produção e a revisão de privacidade ficam separados desta entrega. O risco das permissões atuais continua pendente.

## Situação da revisão

A revisão inicial reproduziu duas confirmações para a mesma entrada em `6364a03` e na primeira otimização. A correção autorizada condiciona a escrita ao estado atual. O Tech Lead aprovou o retorno 404 para registro inexistente. Publicação pendente de aprovação final.

## Escopo e evidências

A auditoria anterior não foi localizada no repositório. A referência foi o pedido de performance e o histórico de correções `40413f2` (staff), `bb36666` (paginação e Excel) e `6364a03` (datas). Sem alterações de banco, RLS, dependências, layout, datas ou infraestrutura.

| Arquivo | Mudança |
|---|---|
| app/api/participantes/route.ts | PATCH condicional usa o retorno do UPDATE para obter nome e lista. POST e DELETE preservados conforme a base. |
| app/admin/eventos/[slug]/page.tsx | Busca normalizada, comparação pt-BR reutilizada e totais por lista em uma passagem com useMemo. |
| app/admin/eventos/[slug]/checkin/page.tsx | Mesma busca e paginação por ID decrescente. |
| app/admin/eventos/[slug]/listas/[listaId]/page.tsx | Paginação por ID mantendo evento e lista. |
| lib/listasParticipantes.ts | WeakMap por objeto, Intl.Collator e leitura em lotes de 1.000 com proteção de cursor. |
| tests/listas.test.cjs | Testes isolados com cliente Supabase e transporte simulado. |

### Medidas e limites

Uma leitura eliminada por check-in ou desfazer bem-sucedido. Na tabela participantes, duas operações passaram a uma. As consultas de autorização, resumo do evento e identificação do autor da auditoria continuam. A paginação exige chamadas adicionais para eventos grandes e pode consultar uma página vazia em múltiplos de 1.000. Assume que o servidor entrega até 1.000 por página. A interface ainda mantém todos os registros em memória.

Na etapa inicial, oito buscas sobre 2.501 contatos sintéticos em Node, com 20 repetições após aquecimento, deram 21,24 ms antes e 2,77 ms depois na amostra central ordenada. Mede apenas o filtro com cache aquecido. Espera-se menor tempo de processamento e uma ida a menos ao servidor por operação. Não foram medidos latência em produção, custo, renderização ou concorrência real.

## Concorrência e auditoria

O PATCH mantém a validação de sessão, papel e vínculo. A escrita contém os filtros de participante e evento e a condição de presença na mesma operação. Para confirmar, aceita false ou null. Para desfazer, exige true e limpa o horário. A criação grava false e a migração de auditoria `sql/20260727_platform_owner_audit_logs.sql` trata null como false por meio de coalesce. Essa compatibilidade foi verificada no repositório, sem consultar o banco.

- Uma transição efetiva retorna 200. Apenas ela chama a auditoria com o nome e a lista devolvidos pelo UPDATE. O estado anterior lógico decorre da condição da escrita. Registro de auditoria e atualização permanecem operações separadas. Uma falha de persistência do log não reverte a presença.
- Se nenhuma linha for alterada, uma leitura limitada ao mesmo evento e participante distingue ausência (404) e conflito (409). Falha nessa leitura retorna 500. Erro de escrita retorna 400 sem consulta adicional. Sessão ausente e staff sem vínculo continuam recebendo 401 e 403.
- O conflito devolve ID, presença atual e horário. A portaria exibe a mensagem na área existente e remove o atalho de desfazer daquele participante. Os handlers da portaria e do painel atualizam somente a linha correspondente em memória. Se o estado mudar novamente antes da leitura, o aviso orienta conferir a presença atual.
- Repetições não substituem o primeiro horário. Após desfazer, uma nova entrada é legítima. A proteção vale por estado atual, sem identificar requisições antigas entregues após um ciclo completo de entrada e saída.

## Suíte permanente e validação

Em 16/12/2026, `node --test` passou em 27 de 27 testes em `tests/listas.test.cjs`. O comando `npm.cmd run build` concluiu a compilação, a verificação de tipos e a geração de 40 páginas. `git diff --check` passou.

| Cenário | Resultado isolado |
|---|---|
| Duas confirmações simultâneas | Uma resposta 200, uma 409, uma gravação de presença e uma tentativa de auditoria do vencedor |
| Dois pedidos simultâneos para desfazer | Um 200, um 409, horário limpo e uma tentativa de auditoria |
| Repetições e nova entrada | Horário inicial mantido na repetição, desfazer repetido bloqueado e nova confirmação aceita |
| Registro legado nulo | Desfazer bloqueado, check-in permitido |
| Sessão, vínculo, outro evento, falhas de escrita e leitura | 401, 403, 404, 400 e 500 nas duas ações, sem auditoria |
| Interface em conflito | As duas ações nas duas telas preservaram os demais objetos e enviaram apenas um PATCH pela interface |
| Paginação e busca | 0, 999, 1.000, 1.001 e 2.501 linhas, erro parcial, cursor repetido, acentos, telefone e cache |

O cliente Supabase e o handler real usam transporte simulado. Uma barreira aguarda dois PATCH antes de avaliar os filtros na linha fictícia compartilhada. O teste confere os filtros emitidos, o autor e os dados enviados à auditoria. Não mede bloqueios reais do PostgreSQL ou RLS. As telas são testadas por trechos das funções TypeScript sem montagem no navegador. Mudanças nos delimitadores dessas funções podem exigir atualização dos testes. Nenhum dado de produção foi usado.

### Exportação, datas e permissões

- Executou-se o carregamento do painel em três páginas fictícias e conferiu-se a sequência completa. Com perfil produtor, a função de exportação gerou dois XLSX em memória sobre o mesmo conjunto. Após reabertura com XLSX, conferiram-se as nove colunas de cada linha, ordem, telefone com zeros iniciais, lista, regra, status, horário e totais. Evento completo com 2.501 inscritos e 834 presentes. Lista individual com 1.251 inscritos e 417 presentes. Sem validação visual no aplicativo Excel.
- Staff recebeu a projeção restrita de listas filtrada por evento, sem correção de slugs. Confirmados bloqueios de edição de lista e exportação, acesso ao check-in vinculado e recusa sem vínculo. Sem ensaio de RLS real.
- A revisão anterior confirmou que os arquivos de criação, edição, permissões, papéis e auditoria permaneceram iguais à base. Na edição, 01/01/2027 às 02h30 UTC correspondeu a 31/12/2026 às 23h30 em Brasília. O payload omitiu horários inalterados, preservou o início ao mudar apenas o término e converteu corretamente os dois campos alterados. Verificado o deslocamento UTC−03 na criação.
