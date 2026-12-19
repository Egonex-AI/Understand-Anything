# Guia de saída em português brasileiro (pt-BR)

Este arquivo fornece orientações específicas para gerar conteúdo do grafo de conhecimento em português brasileiro.

## Convenções de tags

Use tags em português ou termos técnicos consagrados em inglês, sempre em minúsculas e com hífen:

| Padrão | Tags recomendadas |
|---------|-----------------|
| Arquivo de entrada | `ponto-de-entrada`, `barrel`, `exports` ou `entry-point` |
| Funções utilitárias | `utilitarios`, `helpers`, `utility` |
| Manipuladores de API | `api-handler`, `controller`, `endpoint` |
| Modelos de dados | `modelo-de-dados`, `entity`, `schema` ou `data-model` |
| Arquivos de teste | `testes`, `unit-test`, `test` |
| Arquivos de configuração | `configuracao`, `build-system`, `configuration` |
| Infraestrutura | `infraestrutura`, `deployment`, `infrastructure` |
| Documentação | `documentacao`, `guide`, `documentation` |

**Estratégia mista:** mantenha em inglês os termos técnicos mais comuns (`middleware`, `api-handler`...); use o português nas tags descritivas, preferencialmente sem acentos e em kebab-case, de modo que as tags continuem seguras como identificadores.

## Estilo dos resumos

Escreva resumos de 1 a 2 frases em português brasileiro:
- Descreva o **propósito** e o **papel** do arquivo no projeto
- Use voz ativa ("Fornece...", "Processa...", "Gerencia...")
- Evite repetir o nome do arquivo

**Exemplos:**
- Bom: "Fornece utilitários de formatação de datas e limpeza de strings usados em toda a camada de API."
- Ruim: "O arquivo utils contém funções utilitárias."

## Termos técnicos

Mantenha em inglês os termos a seguir (quando não houver tradução consagrada):
- `middleware`, `hook`, `barrel`, `entry-point`
- `ORM`, `REST API`, `CI/CD`, `CRUD`
- `singleton`, `factory`, `observer`
- `interceptor`, `guard`

## Nomes de camadas

Use nomes de camada em português brasileiro:
- `Camada de API`, `Camada de Serviço`, `Camada de Dados`, `Camada de UI`
- `Infraestrutura`, `Configuração`, `Documentação`
- `Camada de Utilitários`, `Camada de Middleware`, `Camada de Testes`

Ou mantenha os nomes em inglês (conforme a convenção da equipe):
- `API Layer`, `Service Layer`, `Data Layer`
