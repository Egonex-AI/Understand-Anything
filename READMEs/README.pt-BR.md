<h1 align="center">Understand Anything</h1>

<p align="center">
  <strong>Transforme qualquer base de código, base de conhecimento ou documentação em um grafo de conhecimento interativo que você pode explorar, buscar e sobre o qual pode fazer perguntas.</strong>
  <br />
  <em>Funciona com Claude Code, Devin, Codex, Cursor, Copilot, Gemini CLI e muito mais.</em>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/23482" target="_blank"><img src="https://trendshift.io/api/badge/repositories/23482" alt="Understand Anything | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

<p align="center">
  <a href="../README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="README.ja-JP.md">日本語</a> | <a href="README.ko-KR.md">한국어</a> | <a href="README.es-ES.md">Español</a> | <a href="README.tr-TR.md">Türkçe</a> | <a href="README.ru-RU.md">Русский</a> | <a href="README.vi-VN.md">Tiếng Việt</a> | <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

<p align="center">
  <a href="#-início-rápido"><img src="https://img.shields.io/badge/Quick_Start-blue" alt="Início rápido" /></a>
  <a href="https://github.com/Egonex-AI/Understand-Anything/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow" alt="Licença: MIT" /></a>
  <a href="https://docs.anthropic.com/en/docs/claude-code"><img src="https://img.shields.io/badge/Claude_Code-8A2BE2" alt="Claude Code" /></a>
  <a href="#codex"><img src="https://img.shields.io/badge/Codex-000000" alt="Codex" /></a>
  <a href="#vs-code--github-copilot"><img src="https://img.shields.io/badge/Copilot-24292e" alt="Copilot" /></a>
  <a href="#copilot-cli"><img src="https://img.shields.io/badge/Copilot_CLI-24292e" alt="Copilot CLI" /></a>
  <a href="#gemini-cli"><img src="https://img.shields.io/badge/Gemini_CLI-4285F4" alt="Gemini CLI" /></a>
  <a href="#opencode"><img src="https://img.shields.io/badge/OpenCode-38bdf8" alt="OpenCode" /></a>
  <a href="#mistral-vibe-cli"><img src="https://img.shields.io/badge/Vibe_CLI-7c3aed" alt="Vibe CLI" /></a>
  <a href="#trae"><img src="https://img.shields.io/badge/Trae-7e22ce" alt="Trae" /></a>
  <a href="#devin"><img src="https://img.shields.io/badge/Devin-111111" alt="Devin" /></a>
  <a href="https://understand-anything.com"><img src="https://img.shields.io/badge/Homepage-d4a574" alt="Homepage" /></a>
  <a href="https://understand-anything.com/demo/"><img src="https://img.shields.io/badge/Live_Demo-00c853" alt="Live Demo" /></a>
</p>

<p align="center">
  <img src="../assets/hero.png" alt="Understand Anything — Transforme qualquer base de código em um grafo de conhecimento interativo" width="800" />
</p>

---

**Você acabou de entrar em um time novo. A base de código tem 200.000 linhas. Por onde você começa?**

O Understand Anything é um [plugin do Claude Code](https://code.claude.com/docs/en/plugins-reference#plugins-reference) que analisa seu projeto com um pipeline multiagente, constrói um grafo de conhecimento de cada arquivo, função, classe e dependência e, então, disponibiliza um dashboard interativo para explorar tudo isso visualmente. Pare de ler código às cegas. Comece a enxergar o panorama geral.

> **O objetivo não é um grafo que impressiona pela complexidade da sua base de código — é um grafo que ensina silenciosamente como cada peça se encaixa.**

---

## ✨ Recursos

> [!NOTE]
> **Quer pular a leitura?** Experimente a [demo ao vivo](https://understand-anything.com/demo/) na nossa [homepage](https://understand-anything.com/) — um dashboard totalmente interativo que você pode mover, dar zoom, buscar e explorar direto no navegador.

### Explore o grafo estrutural

Navegue pela sua base de código como um grafo de conhecimento interativo — cada arquivo, função e classe é um nó que você pode clicar, buscar e explorar. Selecione qualquer nó para ver resumos em português claro, relações e tours guiados.

### Entenda a lógica de negócio

Mude para a visualização de domínio e veja como o seu código se mapeia para processos de negócio reais — domínios, fluxos e etapas apresentados como um grafo horizontal.

### Analise bases de conhecimento

Aponte o `/understand-knowledge` para uma [wiki LLM no padrão Karpathy](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) e obtenha um grafo de conhecimento dirigido por forças com agrupamento por comunidades. O analisador determinístico extrai wikilinks e categorias do `index.md` e, depois, agentes de LLM descobrem relações implícitas, extraem entidades e evidenciam afirmações — transformando sua wiki em um grafo navegável de ideias interconectadas.

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🧭 Tours guiados</h3>
      <p>Passo a passo da arquitetura gerados automaticamente, ordenados por dependência. Aprenda a base de código na ordem certa.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🔍 Busca fuzzy e semântica</h3>
      <p>Encontre qualquer coisa pelo nome ou pelo significado. Busque "quais partes tratam da autenticação?" e obtenha resultados relevantes em todo o grafo.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📊 Análise de impacto de diff</h3>
      <p>Veja quais partes do sistema suas alterações afetam antes de commitar. Entenda os efeitos em cascata pela base de código.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🎭 Interface adaptável por perfil</h3>
      <p>O dashboard ajusta o nível de detalhe conforme quem você é — dev júnior, PM ou usuário avançado.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🏗️ Visualização em camadas</h3>
      <p>Agrupamento automático por camada arquitetural — API, Serviço, Dados, UI, Utilitário — com legenda codificada por cores.</p>
    </td>
    <td width="50%" valign="top">
      <h3>📚 Conceitos de linguagem</h3>
      <p>12 padrões de programação (generics, closures, decorators etc.) explicados em contexto onde quer que apareçam.</p>
    </td>
  </tr>
</table>

---

## 🚀 Início rápido

### 1. Instale o plugin

```bash
/plugin marketplace add Egonex-AI/Understand-Anything
/plugin install understand-anything
```

> **Usando um modelo local?** Para privacidade ou ambientes corporativos, aponte sua plataforma para um provedor de modelo local como o [Ollama](https://docs.ollama.com/integrations) — siga o guia de integração deles para trocar o provedor do modelo.

### 2. Analise sua base de código

```bash
/understand
```

Um pipeline multiagente examina seu projeto, extrai cada arquivo, função, classe e dependência e então constrói um grafo de conhecimento salvo em `.ua/knowledge-graph.json`. (Projetos que já possuem um diretório `.understand-anything/` continuam usando-o — ele permanece como diretório de dados quando presente, então nada precisa ser migrado.)

> **Aviso sobre o uso de tokens:** o `/understand` inicial analisa toda a sua base de código e pode consumir uma quantidade significativa de tokens em projetos grandes. Recomendamos executá-lo em um plano de tokens / assinatura ou usar um modelo local (veja acima) para a inicialização. Execuções subsequentes são incrementais por padrão — apenas os arquivos alterados são reanalisados — então usam bem menos tokens.

**Saída localizada:** use `--language` para gerar conteúdo no idioma de sua preferência:

```bash
# Gerar conteúdo em português brasileiro (descrições dos nós do grafo de conhecimento e interface do dashboard)
/understand --language pt-BR

# Idiomas com suporte: en (padrão), zh, zh-TW, ja, ko, ru, vi, pt-BR
```

Na **primeira execução** em um projeto — quando você não passa `--language` e nenhum idioma está salvo — o `/understand` detecta o idioma da conversa. Se ele não for inglês, pede confirmação (ou a definição de outro idioma) antes de gerar; conversas em inglês não são afetadas. Sua escolha é salva em `.ua/config.json` e reutilizada em todas as execuções seguintes.

O parâmetro `--language` afeta:

- Resumos e descrições de nós no grafo de conhecimento
- Rótulos, botões e tooltips da interface do dashboard
- Explicações dos tours guiados

### 3. Explore o dashboard

```bash
/understand-dashboard
```

Um dashboard web interativo abre com sua base de código visualizada como um grafo — codificado por cores segundo a camada arquitetural, pesquisável e clicável. Selecione qualquer nó para ver seu código, relações e uma explicação em português claro.

### 4. Continue aprendendo

```bash
# Pergunte qualquer coisa sobre a base de código
/understand-chat Como funciona o fluxo de pagamento?

# Analise o impacto das suas alterações atuais
/understand-diff

# Aprofunde-se em um arquivo ou função específica
/understand-explain src/auth/login.ts

# Gere um guia de onboarding para novos integrantes do time
/understand-onboard

# Extraia conhecimento de domínio de negócio (domínios, fluxos, etapas)
/understand-domain

# Analise uma base de conhecimento wiki LLM no padrão Karpathy
/understand-knowledge ~/caminho/para/wiki

# Execute novamente quando quiser — incremental por padrão (apenas arquivos alterados são reanalisados)
/understand

# Atualização automática a cada commit via um hook post-commit
/understand --auto-update

# Limite a um subdiretório (para monorepos enormes)
/understand src/frontend
```

---

## 🌐 Instalação multiplataforma

O Understand-Anything funciona em várias plataformas de IA para programação.

### Claude Code (nativo)

```bash
/plugin marketplace add Egonex-AI/Understand-Anything
/plugin install understand-anything
```

### Instalação em uma linha (Codex / OpenCode / OpenClaw / Antigravity / Gemini CLI / Pi Agent / Vibe CLI / VS Code Copilot / Hermes / Cline / KIMI CLI / Trae / Nanobot / Kiro / Devin)

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/Egonex-AI/Understand-Anything/main/install.sh | bash
# ou pule o prompt passando a plataforma:
curl -fsSL https://raw.githubusercontent.com/Egonex-AI/Understand-Anything/main/install.sh | bash -s codex
```

**Windows (PowerShell):**

```powershell
iwr -useb https://raw.githubusercontent.com/Egonex-AI/Understand-Anything/main/install.ps1 | iex
```

O instalador clona o repositório em `~/.understand-anything/repo` e cria os symlinks corretos para a plataforma escolhida. Reinicie seu CLI/IDE em seguida.

> **Nota sobre a invocação de skills:** o prefixo de invocação difere por plataforma. A maioria das plataformas usa comandos de barra (`/understand`), mas o **Codex usa `$`** — digite `$understand`, não `/understand`. Se nenhum dos prefixos for reconhecido na sua plataforma, basta pedir em linguagem natural: *"Use a skill understand para analisar este projeto."*

- Valores de `<platform>` com suporte: `gemini`, `codex`, `opencode`, `pi`, `openclaw`, `antigravity`, `vibe`, `vscode`, `hermes`, `cline`, `kimi`, `trae`, `nanobot`, `kiro`, `devin`

- Atualize depois:

  - macOS / Linux: `./install.sh --update`

  - Windows: `& "$HOME/.understand-anything/repo/install.ps1" -Update`

- Desinstale:

  - macOS / Linux: `./install.sh --uninstall <platform>`

  - Windows: `& "$HOME/.understand-anything/repo/install.ps1" -Uninstall <platform>`

### Cursor

O Cursor descobre automaticamente o plugin via `.cursor-plugin/plugin.json` quando este repositório é clonado. Nenhuma instalação manual é necessária — basta clonar e abrir no Cursor.

Se a descoberta automática falhar, instale manualmente: abra **Cursor Settings → Plugins**, cole `https://github.com/Egonex-AI/Understand-Anything` no campo de busca e adicione a partir daí.

### VS Code + GitHub Copilot

```bash
/plugin marketplace add Egonex-AI/Understand-Anything
/plugin install understand-anything@understand-anything
```

O VS Code com GitHub Copilot (v1.108+) descobre automaticamente o plugin via `.copilot-plugin/plugin.json` quando este repositório é clonado. Nenhuma instalação manual é necessária — basta clonar e abrir no VS Code.

Para skills pessoais (disponíveis em todos os projetos), execute o `install.sh` acima com a plataforma `vscode`.

### Copilot CLI

```bash
copilot plugin install Egonex-AI/Understand-Anything:understand-anything-plugin
```

### Kiro CLI / IDE

```bash
curl -fsSL https://raw.githubusercontent.com/Egonex-AI/Understand-Anything/main/install.sh | bash -s kiro
```

Após a instalação:

- **Kiro CLI**: `kiro-cli chat --agent understand "Analise este projeto"`

- **Kiro IDE**: as skills ficam em `~/.kiro/skills/` via symlinks e o agente `understand` é escrito em `~/.kiro/agents/understand.json`, então ambos ficam disponíveis após reiniciar o IDE.

Para skills pessoais (disponíveis em todos os projetos), execute o `install.sh` acima com a plataforma `kiro`.

### Devin

O suporte ao Devin tem duas partes: um **plugin** que gera grafos e um **servidor MCP** opcional para consultar grafos e abrir dashboards.

**Plugin (recomendado).** Você obtém as skills com namespace `/understand-anything:*`, os hooks de atualização automática post-commit e os subagentes de análise. O Devin carrega o plugin por sua compatibilidade com plugins do Claude:

```bash
devin auth login   # o gerenciamento de plugins requer login
devin plugins install Egonex-AI/Understand-Anything#understand-anything-plugin
```

Então, em qualquer projeto:

```bash
/understand-anything:understand
```

**Somente skills.** Isso usa o instalador de uma linha acima com a plataforma `devin`. Ele cria symlinks das skills em `~/.agents/skills/`, que o Devin carrega globalmente, e fornece `/understand`, `/understand-chat` etc. sem namespace. Ele não registra os hooks de atualização automática.

**Servidor MCP (opcional).** Ele serve um grafo existente ao Devin (status / search / explain / diff / onboard / dashboard). Construa o workspace uma vez (`pnpm install && pnpm -r build`) e então registre o servidor no `.devin/config.json` do projeto:

```json
{
  "mcpServers": {
    "understand-anything": {
      "command": "node",
      "args": ["/absolute/path/to/Understand-Anything/understand-anything-plugin/packages/mcp/bin/understand-anything-mcp.mjs"]
    }
  }
}
```

A referência completa das ferramentas e exemplos para outros clientes está em [`understand-anything-plugin/packages/mcp/README.md`](../understand-anything-plugin/packages/mcp/README.md).

### Compatibilidade de plataformas

| Plataforma | Status | Método de instalação |
| --- | --- | --- |
| Claude Code | ✅ Nativo | Plugin marketplace |
| Cursor | ✅ Suportado | Descoberta automática |
| VS Code + GitHub Copilot | ✅ Suportado | Descoberta automática |
| Copilot CLI | ✅ Suportado | Instalação via plugin |
| Codex | ✅ Suportado | `install.sh codex` |
| OpenCode | ✅ Suportado | `install.sh opencode` |
| OpenClaw | ✅ Suportado | `install.sh openclaw` |
| Antigravity | ✅ Suportado | `install.sh antigravity` |
| Gemini CLI | ✅ Suportado | `install.sh gemini` |
| Pi Agent | ✅ Suportado | `install.sh pi` |
| Vibe CLI | ✅ Suportado | `install.sh vibe` |
| Hermes | ✅ Suportado | `install.sh hermes` |
| Cline | ✅ Suportado | `install.sh cline` |
| KIMI CLI | ✅ Suportado | `install.sh kimi` |
| Trae | ✅ Suportado | `install.sh trae` |
| Nanobot | ✅ Suportado | `install.sh nanobot` |
| Kiro CLI / IDE | ✅ Suportado | `install.sh kiro` |
| Devin | ✅ Suportado | `devin plugins install` ou `install.sh devin` |

---

## 📦 Compartilhe o grafo com sua equipe

O grafo é apenas JSON — **commite-o uma vez e os colegas pulam o pipeline**. Bom para onboarding, revisões de PR e documentação como código.

> **Exemplo:** [GoogleCloudPlatform/microservices-demo](https://github.com/GoogleCloudPlatform/microservices-demo) — referência em Go / Java / Python / Node com um grafo commitado.

**O que commitar:** tudo em `.ua/`, *exceto* `intermediate/` e `diff-overlay.json` (são arquivos temporários locais). (Projetos legados usam `.understand-anything/` — substitua o nome do diretório abaixo se esse for o diretório presente.)

```gitignore
.ua/intermediate/
.ua/diff-overlay.json
```

**Mantenha-o atualizado:** habilite `/understand --auto-update` — um hook post-commit atualiza o grafo incrementalmente para que cada commit chegue com um grafo correspondente. Ou execute `/understand` manualmente antes das releases.

**Grafos grandes (10 MB+):** rastreie com **git-lfs**.

```bash
git lfs install
git lfs track ".ua/*.json"
git add .gitattributes .ua/
```

### Veja o dashboard sem o Claude Code

Depois que um grafo é gerado e commitado, qualquer pessoa do time pode abri-lo com um único comando — sem Claude Code, sem LLM, sem chave de API. Apenas Node.js (>= 18) é necessário:

```bash
npx https://github.com/Egonex-AI/Understand-Anything/releases/latest/download/understand-anything-viewer.tgz /path/to/analyzed/project
```

O terminal imprime uma URL com token (`http://127.0.0.1:5173/?token=…`) e abre o dashboard interativo completo no seu navegador. O diretório do projeto (padrão: diretório atual) deve conter o diretório de dados commitado (`.ua/`, ou o legado `.understand-anything/`). Tudo é servido em modo somente leitura a partir do disco local — nenhuma chamada de LLM, nenhum dado sai da sua máquina.

Trabalhando a partir de um clone? `pnpm install && pnpm --filter @understand-anything/core build` e então `GRAPH_DIR=/path/to/analyzed/project pnpm dev:dashboard` faz o mesmo via o servidor de desenvolvimento do Vite.

---

## 🔧 Por dentro

### Híbrido Tree-sitter + LLM

Análise estática e LLMs fazem o que cada um faz melhor:

- **Tree-sitter (determinístico)** — analisa o código-fonte em uma árvore de sintaxe concreta e extrai fatos estruturais: imports, exports, definições de funções/classes, chamadas e herança. Pré-resolvido em um `importMap` durante a fase de varredura e passado aos analisadores de arquivos para que eles não precisem re-derivar imports do código-fonte. Mesma entrada → mesma saída, em toda execução. Também alimenta a detecção de alterações baseada em fingerprint para atualizações incrementais.

- **LLM (semântico)** — lê a estrutura analisada junto com o código-fonte original para produzir o que os analisadores não conseguem: resumos claros, tags, atribuições de camadas arquiteturais, mapeamento de domínio de negócio, tours guiados e explicações de conceitos de linguagem.

Essa divisão é o motivo de o grafo ser reproduzível no lado estrutural (o mesmo código sempre produz as mesmas arestas) ao mesmo tempo em que captura a intenção no lado semântico (para que um arquivo *serve*, não apenas o que ele importa).

### Pipeline multiagente

O comando `/understand` orquestra 5 agentes especializados, `/understand-domain` adiciona um 6º e `/understand-knowledge` adiciona um 7º:

| Agente | Função | Usado por |
| --- | --- | --- |
| `project-scanner` | Descobre arquivos, detecta linguagens e frameworks | `/understand` |
| `file-analyzer` | Extrai funções, classes, imports; produz nós e arestas do grafo | `/understand` |
| `architecture-analyzer` | Identifica camadas arquiteturais | `/understand` |
| `tour-builder` | Gera tours guiados de aprendizado | `/understand` |
| `graph-reviewer` | Valida a completude e a integridade referencial do grafo. Executa inline por padrão; use `--review` para revisão completa por LLM | `/understand` |
| `domain-analyzer` | Extrai domínios de negócio, fluxos e etapas de processo | `/understand-domain` |
| `article-analyzer` | Extrai entidades, afirmações e relações implícitas de artigos da wiki | `/understand-knowledge` |

Analisadores de arquivos executam em paralelo, com até 5 workers simultâneos e 20–30 arquivos por lote.

O pipeline também suporta atualizações incrementais: apenas os arquivos alterados desde a última execução são reanalisados.

---

## 🎥 Comunidade

Um passo a passo feito pela comunidade, do **Better Stack**.

<p align="center">
  <a href="https://www.youtube.com/watch?v=VmIUXVlt7_I"><img src="https://img.youtube.com/vi/VmIUXVlt7_I/maxresdefault.jpg" alt="Passo a passo da comunidade feito pelo Better Stack — assista no YouTube" width="480" /></a>
  <br />
  <em><a href="https://www.youtube.com/watch?v=VmIUXVlt7_I">Assista no YouTube &rarr;</a></em>
</p>

Fez um vídeo, artigo de blog ou tutorial? Abra uma issue ou PR — ficamos felizes em destacá-lo aqui.

---

## 🤝 Contribuindo

Contribuições são bem-vindas! Veja como começar:

1. Faça fork do repositório
2. Crie uma branch de feature (`git checkout -b feature/minha-feature`)
3. Execute os testes (`pnpm --filter @understand-anything/core test`)
4. Commite suas alterações e abra um pull request

Abra uma issue primeiro para mudanças maiores, para podermos discutir a abordagem.

---

<p align="center">
  <strong>Pare de ler código às cegas. Comece a entender tudo.</strong>
</p>

## Histórico de estrelas

<a href="https://www.star-history.com/?repos=Egonex-AI%2FUnderstand-Anything&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/image?repos=Egonex-AI/Understand-Anything&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/image?repos=Egonex-AI/Understand-Anything&type=date&legend=top-left" />
   <img alt="Gráfico do histórico de estrelas" src="https://api.star-history.com/image?repos=Egonex-AI/Understand-Anything&type=date&legend=top-left" />
 </picture>
</a>

<p align="center">
  <em>Obrigado a todos que usaram e contribuíram — saber que isso economiza o tempo das pessoas é o que fez valer a pena construir.</em>
</p>

<p align="center">
  Licença MIT &copy; Yuxiang Lin e Infinite Universe, Inc.
</p>
