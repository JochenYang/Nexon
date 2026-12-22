<p align="center">
  <img src="desktop/build/nexon-logo.svg" width="320" alt="Nexon" />
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-23262d?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-23262d?style=flat-square" />
  <img alt="Electron" src="https://img.shields.io/badge/electron-39.8.10-23262d?style=flat-square" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.7-23262d?style=flat-square" />
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-23262d?style=flat-square" />
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <b>Français</b> · <a href="README.es.md">Español</a>
</p>

# Nexon

**Exécution autonome, pilotée par vous.**

Nexon est un agent personnel et un poste de travail de bureau conçu pour travailler à vos côtés. Il comprend votre intention, planifie et mène vos tâches à bien dans votre véritable espace de travail, tout en gardant chaque étape, changement et limite transparent.

Ce qu'il conserve, c'est un prompt descriptif court et un contexte que le modèle gère lui-même ; ce qu'il ajoute, c'est un poste de travail pour la personne au clavier : des conversations groupées par projet, des fournisseurs et des modèles choisis dans le compositeur, des modes de permission qui s'arrêtent avant d'exécuter, et un relevé de ce que chaque tour a modifié.

## L'idée

Les harnais courants intègrent des règles de stratégie, des dizaines d'outils, des délais fixes et une compaction automatique. Pour un modèle de pointe, tout cela devient une cage. La règle de Nexon :

> Faites confiance au jugement du modèle. Transformez l'intention en concret. Gardez le dernier mot.

| Décision | Nexon |
|---|---|
| Comment mener la tâche | un prompt purement descriptif, **aucune règle** |
| Quels outils utiliser | les outils nécessaires à la tâche : des outils intégrés comme `bash`, `read`, `write`, `edit`, `grep`, `find`, `fetch`, `websearch`, `browser`, `code` et `plugin`, plus les skills, sous-agents et serveurs MCP chargés selon le besoin |
| Durée d'une commande | le modèle fixe `timeout_s` à chaque appel |
| Ce qui reste dans le contexte | le modèle modifie `transcript.json` lui-même ; le harnais adopte sa modification |
| Contexte trop long | l'erreur du fournisseur, puis une compaction déterministe et une nouvelle tentative |

Le noyau est un runtime complet et mature, pas une fine couche d'abstraction : il fournit les outils, la gestion du contexte, les frontières de permission et les points d'extension nécessaires à un vrai travail. Ce que Nexon ajoute est choisi une pièce à la fois, et chaque pièce est quelque chose que le modèle ne peut pas faire seul : être arrêté, savoir pourquoi une requête a été refusée, lire l'`AGENTS.md` d'un projet, confier une sous-tâche à un contexte neuf ou packager un flux de travail en plugin.

## Ce que vous obtenez

- **Noyau** — une boucle ReAct, un transcript géré par le modèle, un vrai bash dans son propre groupe de processus, un garde-fou anti-boucle qui met fin aux spirales en lecture seule, et une compaction en cas de dépassement de contexte.
- **Application de bureau** — une fenêtre Electron autour du service local : page React + beUI, barre de titre personnelle, barre latérale des conversations, panneaux du compositeur, terminal, navigateur et panneaux de droite.
- **Fournisseurs** — Anthropic Messages, Chat Completions et Responses dans une même liste de profils ; clés dans un fichier à accès restreint ; test par modèle ; découverte des modèles.
- **Modes de permission** — Plan, Confirm changes, Autonomous et Full access ; les approbations s'affichent en cartes dans la conversation, avec un contrôle de confiance des dossiers pour les exécutions ponctuelles et planifiées.
- **Sous-agents et Agent Teams** — délégations ponctuelles à contexte indépendant, et collaboration persistante Lead/Worker partageant un worktree.
- **Extensions** — skills, hooks, commandes, serveurs MCP et plugins installables comme un tout ; voir [docs/plugins.md](docs/plugins.md).
- **Mémoire, planifications, SSH et navigateur intégré** — mémoire inter-sessions, exécutions planifiées, connexions distantes et panneau navigateur à session persistante piloté par l'outil `browser`.

## Démarrage rapide

```bash
npm run setup          # installe les dépendances racine et du renderer
npm run build          # compile TS -> dist/ et construit la page -> desktop/renderer/dist
npm run desktop        # fenêtre Electron autour de nexon web
npm run desktop:smoke  # contrôle sans tête : charge la page et imprime une ligne JSON
```

L'application demande le service local à `nexon web --background` : elle réutilise un démon sain ou en démarre un, et à la fermeture n'arrête que le démon qu'elle a lancé. Les sessions vivent dans `~/.nexon` (`NEXON_HOME`), un dossier chacune ; les mêmes dossiers fonctionnent avec `nexon --session DIR --resume`.

`NEXON_HOME` doit se trouver sur un volume capable d'appliquer une ACL Windows explicite (NTFS ou ReFS, pas une clé FAT/exFAT ni un partage réseau qui ignore `icacls`) : `web.json` porte le jeton du service et Nexon refuse de démarrer le service si ce fichier ne peut être restreint au compte courant.

### CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # tâche ponctuelle
nexon web --background                                                     # service de la page
nexon stats [--json]        # sessions, tours, jetons et coût par projet
nexon doctor [--network]    # config, variable de clé, git, disque, point de terminaison
nexon gc [--older-than N] [--apply]   # dry-run par défaut ; --apply supprime
nexon update [--offline]    # rapporte, n'installe jamais
nexon                       # TUI interactive si le terminal le permet
```

L'application de bureau lit son point de terminaison et sa clé depuis les profils de fournisseur sous `NEXON_HOME`. Le CLI ponctuel et la TUI lisent une configuration JSON à la place (voir `--help`) ; la clé API **n'est jamais** stockée dans la configuration — elle est lue depuis la variable d'environnement nommée par `apiKeyEnv`.

```json
{
  "model": "auto/hy4flash-free",
  "apiBase": "https://cpa.geluman.cn/magpie/v1",
  "apiKeyEnv": "HERMES_MAGPIE_API_KEY",
  "workdir": "/tmp",
  "contextWindow": 983040,
  "maxTurns": 0,
  "pricing": { "input": 0, "output": 0 }
}
```

`maxTurns` est une limite optionnelle de la boucle de modèle pour un message ; `0` (le défaut) signifie aucune limite — une longue tâche court jusqu'à la fin, l'arrêt sur place ou le budget que vous fixez (`--max-turns N` le règle par exécution).

### Tests

```bash
npm test                  # tous les fichiers, y compris l'intégration avec le vrai modèle
npm run test:unit         # tests unitaires du noyau, fournisseur simulé, sans réseau
npm run test:server       # chemin HTTP/SSE de la page, modèle scripté
npm run test:integration  # vrai modèle via le point de terminaison configuré
```

La liste complète des commandes, la couverture des tests et l'empaquetage sont dans [docs/development.md](docs/development.md).

### Empaquetage

```bash
npm run pack:dir     # build non empaqueté dans release/win-unpacked
npm run dist:win     # NSIS + zip (non signé sans CSC_LINK/CSC_KEY_PASSWORD)
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

La mise à jour automatique passe par `electron-updater` et ne vérifie que lorsqu'un flux `publish` est configuré dans `electron-builder.yml`. Détails dans [docs/development.md](docs/development.md#release-workflow).

## Documentation

| Document | Contenu |
|---|---|
| [docs/README.md](docs/README.md) | Index de la documentation et sources uniques |
| [docs/architecture.md](docs/architecture.md) | Noyau et couches bureau, modèle de permissions, comportement à l'exécution, sécurité, contraintes d'empaquetage |
| [docs/development.md](docs/development.md) | Installation, build, tests, empaquetage, contrôle et workflow de publication |
| [docs/plugins.md](docs/plugins.md) | Manifeste de plugin et points d'extension |
| [design.md](design.md) | Système visuel : jetons, échelle typographique, mouvement, composants, spécifications de pages, liste QA |
| [docs/plans/README.md](docs/plans/README.md) | Index des statuts des plans de tâches |
| [AGENTS.md](AGENTS.md) | Point d'entrée et règles strictes pour les agents travaillant dans ce dépôt |

## Sécurité

Nexon **n'a pas de bac à sable** : bash s'exécute avec vos permissions. Le filtrage des variables d'environnement garde les jetons hors de la sortie des commandes par défaut, mais c'est de l'hygiène, pas une frontière. Exécutez les tâches non fiables dans un conteneur ou une VM. Les modes de permission, le contrôle de confiance des dossiers, la gestion des identifiants et la mise en quarantaine de `.nexon/` sont décrits dans [docs/architecture.md](docs/architecture.md#security).

## Licence

MIT — voir [LICENSE](LICENSE). Les composants, icônes et polices tiers sont crédités dans [desktop/NOTICE.md](desktop/NOTICE.md).
