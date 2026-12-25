/**
 * The marketplace: a few plugins this host picks from public repositories, then a public catalogue
 * fetched at run time. Addresses come from these two lists, never from a request: a client can name
 * an entry but not a location to clone or download from. A pick is installed from a folder of its
 * repository (a git source); the catalogue names zip packages.
 */
import fs from "node:fs";
import path from "node:path";

import { isPluginName, isRelativeInside, type PluginInterface } from "./plugins.js";
import { atomicWriteJson, restrictFileToCurrentUser } from "./providers/store.js";

/** Default public catalogue URL (domestic CNB mirror, HTTPS with SHA-256 verified packages). */
const PUBLIC_CATALOGUE_URL = "https://cnb.cool/Shardlight/nexon-plugins/-/git/raw/main/marketplace.json";
/** The host the catalogue names its packages and its pictures on; the page allows a picture from it. */
export const PUBLIC_CATALOGUE_HOST = new URL(PUBLIC_CATALOGUE_URL).host;
const CATALOGUE_TTL_MS = 12 * 60 * 60 * 1000;
const CATALOGUE_TIMEOUT_MS = 4_500;
const MAX_CATALOGUE_BYTES = 4 * 1024 * 1024;
const CACHE_MODE = 0o600;

/**
 * Optional HTTPS mirror override (`NEXON_MARKETPLACE_URL`) so deployments in mainland China can
 * serve the vetted catalogue from a fast domestic CDN. Non-https or malformed values are ignored.
 */
export function resolveCatalogueUrl(): string {
  const override = process.env.NEXON_MARKETPLACE_URL?.trim();
  if (override && isHttps(override)) return override;
  return PUBLIC_CATALOGUE_URL;
}

/** Deduplicated background refreshes keyed by cache file path so SWR never piles up requests. */
const inFlightCatalogueRefreshes = new Map<string, Promise<void>>();

/**
 * Catalogue entries left out on purpose because they depend on another product's agent,
 * authenticated ToolHub backend, or host-only SDK rather than running standalone in Nexon.
 */
const LEFT_OUT_OF_CATALOGUE: ReadonlySet<string> = new Set([
  "mimosa",
  "autoresearch",
  "zcode-mcp-app-dev",
  "video-agent-kit",
  "image-generation",
  "video-generation",
  "legal",
  "mozlen",
  "zhihuiya",
  "rfauto",
  "jev-decisions",
]);

export type Surface = "commands" | "agents" | "skills" | "mcp" | "hooks" | "runtime" | "ui";

export interface MarketplaceEntry {
  /** The plugin name, which is also its folder name and its installed folder name. */
  id: string;
  displayName?: string;
  displayNameI18n?: Record<string, string>;
  description: string;
  descriptionI18n?: Record<string, string>;
  /** Only an https address is kept. */
  icon?: string;
  /** Presentation metadata of the installed plugin when its manifest declares `interface`. */
  interface?: PluginInterface;
  /** The catalogue's own name for the group; "" when it gives none. */
  category: string;
  surfaces: Surface[];
  /** The list has one source today, the public catalogue; the field is what the page groups by. */
  segment: "public";
  /** Only an https address is kept. */
  homepage?: string;
  source:
    /** A folder of a public repository; an empty `path` is the repository's root. */
    | { kind: "git"; repo: string; path: string }
    | { kind: "zip"; url: string; sha256: string; path: string; version: string };
}

/**
 * One pick: its name and description in every language the page ships, where it lives, and what
 * it offers. The icon is its author's picture on the repository host; an entry carries no address
 * other than the repository a pick is read from.
 */
function pick(input: {
  id: string;
  repo: string;
  /** The plugin's folder inside the repository; absent means the repository is the plugin. */
  path?: string;
  category: string;
  surfaces: Surface[];
  names: Record<string, string>;
  descriptions: Record<string, string>;
}): MarketplaceEntry {
  return {
    id: input.id,
    displayName: input.names.en,
    displayNameI18n: input.names,
    description: input.descriptions.en,
    descriptionI18n: input.descriptions,
    category: input.category,
    surfaces: input.surfaces,
    segment: "public",
    homepage: input.repo,
    source: { kind: "git", repo: input.repo, path: input.path ?? "" },
  };
}

/**
 * Public plugins this host picks itself, listed ahead of the catalogue. Nothing here is a package
 * this app hosts: an entry says where a plugin lives (a folder of a public repository) and what it
 * offers, and installing reads it from there. Only plugins this host can translate whole belong
 * here — skills, commands and agents, and nothing that needs a part of another host — and each one
 * was read before it was listed. The repository can change afterwards, so a preview refuses a
 * source that offers a part its entry does not list.
 */
export const CURATED_PLUGINS: readonly MarketplaceEntry[] = [
  // A short set of rules for how to go about a change: say what you assume, keep it simple, touch
    // only what the request needs, and define what "done" verifies. One skill, nothing else.
  pick({
    id: "andrej-karpathy-skills",
    repo: "https://github.com/multica-ai/andrej-karpathy-skills",
    category: "developer-tools",
    surfaces: ["skills"],
    names: {
      en: "Karpathy Guidelines",
      "zh-CN": "Karpathy 编码准则",
      ja: "Karpathy ガイドライン",
      ko: "Karpathy 가이드라인",
      fr: "Principes de Karpathy",
      es: "Principios de Karpathy",
    },
    descriptions: {
      en: "Rules of behaviour that keep a model from overcomplicating code: state your assumptions, keep it simple, change only what the request needs, and define what \"done\" verifies.",
      "zh-CN": "一套约束模型写代码行为的准则：先说清假设、从简实现、只改需求涉及的地方、为「完成」定出可验证的标准。",
      ja: "AI によるコードの書き過ぎを防ぐ行動指針。前提を明示する、シンプルに保つ、依頼に関わる部分だけを変える、「できた」を検証可能にする。",
      ko: "AI가 코드를 지나치게 복잡하게 만들지 않도록 하는 행동 지침: 가정을 먼저 밝히고, 단순하게 유지하고, 요청과 관련된 부분만 바꾸고, 검증 가능한 완료 기준을 정합니다.",
      fr: "Des règles de comportement qui évitent à une IA de compliquer le code : expliciter les hypothèses, rester simple, ne changer que ce que la demande exige, définir un critère de fin vérifiable.",
      es: "Reglas de comportamiento que evitan que una IA complique el código: explicitar las suposiciones, mantenerlo simple, cambiar solo lo que pide la tarea y definir un criterio de fin verificable.",
    },
  }),
  // How interfaces should move and answer: animation, choreography, gestures, feedback, layout
    // shift, design review. Skills only; one of them reads nothing unless the person names sessions.
  pick({
    id: "emil",
    repo: "https://github.com/emilkowalski/skills",
    category: "developer-tools",
    surfaces: ["skills"],
    names: {
      en: "Emil: Animation and UI Polish",
      "zh-CN": "Emil：动效与界面打磨",
      ja: "Emil：アニメーションと UI の仕上げ",
      ko: "Emil: 애니메이션과 UI 다듬기",
      fr: "Emil : animation et finitions d'interface",
      es: "Emil: animación y acabado de interfaz",
    },
    descriptions: {
      en: "Emil Kowalski's skills for better interfaces: how to animate, choreograph motion, handle gestures, give feedback, fix layout shift and review a design, for designers and engineers alike.",
      "zh-CN": "Emil Kowalski 的界面技能：怎么做动画与动效编排、处理手势、给出反馈、消除布局抖动、评审设计，设计师和工程师都能用。",
      ja: "Emil Kowalski の UI スキル。アニメーションとモーションの設計、ジェスチャ、フィードバック、レイアウトシフトの解消、デザインレビューを、デザイナーとエンジニアの両方に向けて解説します。",
      ko: "Emil Kowalski의 UI 스킬: 애니메이션과 모션 설계, 제스처 처리, 피드백 주기, 레이아웃 이동 고치기, 디자인 검토를 디자이너와 엔지니어 모두를 위해 다룹니다.",
      fr: "Les compétences d'Emil Kowalski pour de meilleures interfaces : animer, chorégraphier le mouvement, gérer les gestes, donner du feedback, corriger les décalages de mise en page et relire un design.",
      es: "Las habilidades de Emil Kowalski para mejores interfaces: animar, coreografiar el movimiento, gestionar gestos, dar feedback, corregir saltos de diseño y revisar un diseño.",
    },
  }),
  // Reference material for the parts of a developer's day that recur, and one sub-agent to reason
    // about a monorepo's shape.
  pick({
    id: "developer-essentials",
    repo: "https://github.com/wshobson/agents",
    path: "plugins/developer-essentials",
    category: "developer-tools",
    surfaces: ["skills", "agents"],
    names: {
      en: "Developer Essentials",
      "zh-CN": "开发者必备",
      ja: "開発者エッセンシャル",
      ko: "개발자 필수 스킬",
      fr: "Essentiels du développeur",
      es: "Esenciales para desarrolladores",
    },
    descriptions: {
      en: "Eleven reference skills for day-to-day development — Git workflows, SQL optimization, error handling, code review, end-to-end testing, authentication, debugging and monorepo build tools — plus a sub-agent that reasons about a monorepo's shape.",
      "zh-CN": "十一个日常开发参考技能：Git 工作流、SQL 优化、错误处理、代码评审、端到端测试、认证、调试、monorepo 构建工具，外加一个分析 monorepo 结构的子代理。",
      ja: "日常開発のための 11 のリファレンススキル。Git ワークフロー、SQL の最適化、エラー処理、コードレビュー、E2E テスト、認証、デバッグ、モノレポのビルドツールを扱い、モノレポの構造を考えるサブエージェントも付きます。",
      ko: "일상 개발을 위한 참고 스킬 11개: Git 워크플로, SQL 최적화, 오류 처리, 코드 리뷰, E2E 테스트, 인증, 디버깅, 모노레포 빌드 도구. 모노레포 구조를 분석하는 서브에이전트 한 개도 포함됩니다.",
      fr: "Onze compétences de référence pour le développement au quotidien — workflows Git, optimisation SQL, gestion d'erreurs, revue de code, tests de bout en bout, authentification, débogage et outils de build monorepo — plus un sous-agent qui raisonne sur la structure d'un monorepo.",
      es: "Once habilidades de referencia para el desarrollo diario — flujos de Git, optimización de SQL, gestión de errores, revisión de código, pruebas de extremo a extremo, autenticación, depuración y herramientas de build para monorepos — más un subagente que analiza la estructura de un monorepo.",
    },
  }),
  // Patterns for the language most projects here are written in, two sub-agents for the hard
    // questions, and one command that lays out a new project.
  pick({
    id: "javascript-typescript",
    repo: "https://github.com/wshobson/agents",
    path: "plugins/javascript-typescript",
    category: "developer-tools",
    surfaces: ["skills", "commands", "agents"],
    names: {
      en: "JavaScript and TypeScript",
      "zh-CN": "JavaScript 与 TypeScript",
      ja: "JavaScript と TypeScript",
      ko: "JavaScript와 TypeScript",
      fr: "JavaScript et TypeScript",
      es: "JavaScript y TypeScript",
    },
    descriptions: {
      en: "Patterns for modern JavaScript, TypeScript's advanced types, Node.js backends and testing; two sub-agents for hard JS and TS questions; and a command that lays out a TypeScript project with pnpm, tests and tooling.",
      "zh-CN": "现代 JavaScript、TypeScript 高级类型、Node.js 后端与测试的模式；两个应付 JS、TS 难题的子代理；一个用 pnpm、测试和工具链搭建 TypeScript 项目的命令。",
      ja: "モダンな JavaScript、TypeScript の高度な型、Node.js バックエンドとテストのパターン。JS と TS の難問に答える 2 つのサブエージェント、pnpm・テスト・ツール備えで TypeScript プロジェクトを生成するコマンドも付きます。",
      ko: "모던 JavaScript, TypeScript 고급 타입, Node.js 백엔드와 테스트의 패턴. JS와 TS의 어려운 문제를 위한 서브에이전트 두 개, pnpm·테스트·도구를 갖춘 TypeScript 프로젝트를 만드는 명령 한 개.",
      fr: "Des modèles pour JavaScript moderne, les types avancés de TypeScript, les backends Node.js et les tests ; deux sous-agents pour les questions JS et TS difficiles ; une commande qui crée un projet TypeScript avec pnpm, des tests et les outils.",
      es: "Patrones para JavaScript moderno, los tipos avanzados de TypeScript, backends de Node.js y pruebas; dos subagentes para las cuestiones difíciles de JS y TS; un comando que crea un proyecto TypeScript con pnpm, pruebas y herramientas.",
    },
  }),
  pick({
    id: "python-development",
    repo: "https://github.com/wshobson/agents",
    path: "plugins/python-development",
    category: "developer-tools",
    surfaces: ["skills", "commands", "agents"],
    names: {
      en: "Python Development",
      "zh-CN": "Python 开发套件",
      ja: "Python 開発キット",
      ko: "Python 개발 키트",
      fr: "Développement Python",
      es: "Desarrollo Python",
    },
    descriptions: {
      en: "Modern Python engineering patterns, type safety, async workflows, pytest practices, and focused specialist agents for backend and scripting tasks.",
      "zh-CN": "现代 Python 工程实践：类型安全、异步编程、pytest 测试模式与后端/脚本开发专用子代理。",
      ja: "モダンな Python 開発パターン。型安全性、非同期処理、pytest、バックエンドとスクリプト向けの専門エージェントを収録。",
      ko: "현대 Python 개발 패턴: 타입 안정성, 비동기 처리, pytest 테스트 및 백엔드/스크립트 전문 에이전트.",
      fr: "Bonnes pratiques Python modernes : typage strict, asynchrone, tests pytest et agents spécialisés pour le backend et les scripts.",
      es: "Patrones modernos de Python: seguridad de tipos, asincronía, pytest y agentes especializados para backend y scripts.",
    },
  }),
  // Deterministic model tests and property-based tests for real software in one skill. The skill
    // adds tests to a project and reads their failures; the project's own package manager installs
    // the tear package. MIT licensed; the repository is the entry's homepage.
  pick({
    id: "tear",
    repo: "https://github.com/anomalyco/tear",
    path: "skills/tear",
    category: "developer-tools",
    surfaces: ["skills"],
    names: {
      en: "Tear: Deterministic and Property-Based Testing",
      "zh-CN": "Tear：确定性测试与基于属性的测试",
      ja: "Tear：決定論的テストとプロパティベーステスト",
      ko: "Tear: 결정적 테스트 및 속성 기반 테스트",
      fr: "Tear : tests déterministes et tests basés sur les propriétés",
      es: "Tear: pruebas deterministas y basadas en propiedades",
    },
    descriptions: {
      en: "A testing toolkit for finding concurrency, state and protocol bugs in real software: deterministic model tests drive a real app, a system of processes or a browser component, while property-based tests run in TypeScript, Rust, Swift or Kotlin and failures shrink to a minimal replayable case. This skill guides adding tear tests to a project and reading their failures; each project installs the tear package with its own package manager. MIT licensed.",
      "zh-CN": "在真实软件里查找并发、状态与协议缺陷的测试工具：确定性模型测试驱动真实应用、多进程系统或浏览器组件，基于属性的测试覆盖 TypeScript、Rust、Swift 与 Kotlin，失败会收缩到最小可复现用例。本技能指导为项目添加 tear 测试并读懂失败；项目需用自己的包管理器安装对应的 tear 包。MIT 许可。",
      ja: "実ソフトウェアの並行性・状態・プロトコルの不具合を見つけるテストツールキット。決定論的なモデルテストが実アプリ、プロセスのシステム、ブラウザコンポーネントを動かし、プロパティベーステストは TypeScript・Rust・Swift・Kotlin で実行され、失敗は最小の再現ケースまで縮小されます。このスキルはプロジェクトに tear テストを追加して失敗を読む手順を案内します。各プロジェクトが自分のパッケージマネージャーで tear パッケージを導入します。MIT ライセンス。",
      ko: "실제 소프트웨어에서 동시성, 상태, 프로토콜 버그를 찾는 테스트 툴킷입니다. 결정론적 모델 테스트는 실제 앱, 프로세스 시스템, 브라우저 컴포넌트를 구동하고, 속성 기반 테스트는 TypeScript, Rust, Swift, Kotlin에서 실행되며, 실패는 최소 재현 사례로 축소됩니다. 이 스킬은 프로젝트에 tear 테스트를 추가하고 실패를 읽는 방법을 안내합니다. 각 프로젝트는 자체 패키지 관리자로 tear 패키지를 설치합니다. MIT 라이선스.",
      fr: "Une boîte à outils de test pour trouver les bugs de concurrence, d'état et de protocole dans du vrai logiciel : des tests de modèle déterministes pilotent une vraie application, un système de processus ou un composant de navigateur, tandis que les tests basés sur les propriétés tournent en TypeScript, Rust, Swift ou Kotlin et les échecs se réduisent à un cas minimal rejouable. Cette compétence explique comment ajouter des tests tear à un projet et lire leurs échecs ; chaque projet installe le paquet tear avec son propre gestionnaire de paquets. Licence MIT.",
      es: "Un conjunto de herramientas de pruebas para encontrar errores de concurrencia, estado y protocolo en software real: las pruebas de modelo deterministas ejecutan una aplicación real, un sistema de procesos o un componente de navegador, mientras que las pruebas basadas en propiedades se ejecutan en TypeScript, Rust, Swift o Kotlin y los fallos se reducen a un caso mínimo reproducible. Esta habilidad guía cómo añadir pruebas tear a un proyecto y leer sus fallos; cada proyecto instala el paquete tear con su propio gestor de paquetes. Licencia MIT.",
    },
  }),
];

/**
 * The complete list: the picks, then the catalogue's entries in the order it named them. A
 * catalogue entry that shares a name with a pick is left out: two entries naming one plugin would
 * make the list ambiguous and the install target unclear. `curated` stands in for the picks, and
 * null means none of them, which is how a run that must stay offline gets the catalogue alone.
 */
export function allMarketplaceEntries(
  catalogue: readonly MarketplaceEntry[],
  curated: readonly MarketplaceEntry[] | null = CURATED_PLUGINS,
): MarketplaceEntry[] {
  const picks = curated ?? [];
  const taken = new Set(picks.map((entry) => entry.id));
  return [...picks, ...catalogue.filter((entry) => !taken.has(entry.id))];
}

/** One package the catalogue names, for telling an installed copy's update by its checksum. */
export interface CatalogueArchive {
  name: string;
  url: string;
  sha256: string;
}

export interface CatalogueLoad {
  /** When the returned entries were fetched; null when they did not come from the catalogue. */
  fetchedAt: number | null;
  /** Why the catalogue could not be read; null on success. */
  failure: string | null;
  entries: MarketplaceEntry[];
  /** The packages of the entries left out of the list; see `catalogueArchives`. */
  leftOut: CatalogueArchive[];
}

/**
 * Every package the catalogue names, the entries left out of the list included. A person may
 * still hold one of those from before it was left out; told by its checksum here, its update is
 * decided without a request, instead of its address being read as a repository to clone.
 */
export function catalogueArchives(load: CatalogueLoad): CatalogueArchive[] {
  const listed = load.entries.flatMap((item): CatalogueArchive[] =>
    item.source.kind === "zip" ? [{ name: item.id, url: item.source.url, sha256: item.source.sha256 }] : []);
  return [...listed, ...load.leftOut];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isHttps(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "";
  } catch {
    return false;
  }
}

/** A URL shown in a failure never carries credentials or a signed query string. */
function sanitizeText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s'"`]*@/gi, "$1***@")
    .replace(/([?&](?:token|key|secret|sig|signature|password)=)[^&\s'"`]*/gi, "$1***");
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, text] of Object.entries(value)) {
    if (typeof text === "string") result[key] = text;
  }
  return result;
}

const SURFACE_NAMES: Readonly<Record<string, Surface>> = Object.freeze({
  command: "commands",
  commands: "commands",
  agent: "agents",
  agents: "agents",
  skill: "skills",
  skills: "skills",
  mcp: "mcp",
  hook: "hooks",
  hooks: "hooks",
  runtime: "runtime",
  ui: "ui",
});

/** The catalogue's component names as this host's surfaces; unknown names are ignored. */
function surfacesOf(componentTypes: unknown): Surface[] {
  if (!Array.isArray(componentTypes)) return [];
  const surfaces: Surface[] = [];
  for (const value of componentTypes) {
    if (typeof value !== "string") continue;
    const surface = SURFACE_NAMES[value.toLowerCase()];
    if (surface === undefined || surfaces.includes(surface)) continue;
    surfaces.push(surface);
  }
  return surfaces;
}

/**
 * One catalogue entry in this host's shape, or null when it is malformed, paid, brings an
 * interface, or names a package this host cannot check. A single bad entry is dropped, not turned
 * into a failure. Whether it is listed is `normalizeEntries`' decision.
 */
function normalizeEntry(raw: unknown): MarketplaceEntry | null {
  if (!isRecord(raw)) return null;
  const name = raw.name;
  if (!isPluginName(name)) return null;
  if (raw.requiresPaidPlan === true) return null;

  const source = raw.source;
  if (!isRecord(source)) return null;
  if (!isHttps(source.url)) return null;
  const sha256 = source.sha256;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) return null;
  const memberPath = source.path;
  if (typeof memberPath !== "string" || memberPath === "" || !isRelativeInside(memberPath)) return null;

  const surfaces = surfacesOf(raw.componentTypes);
  // A plugin that brings an interface needs a host runtime this build does not have; a row that
  // can only say "not supported" is noise, so it is left out of the list entirely.
  if (surfaces.includes("ui")) return null;
  const normalized: MarketplaceEntry = {
    id: name,
    description: typeof raw.description === "string" ? raw.description : "",
    category: typeof raw.category === "string" ? raw.category : "",
    surfaces,
    segment: "public",
    source: {
      kind: "zip",
      url: source.url,
      sha256: sha256.toLowerCase(),
      path: memberPath,
      version: typeof raw.version === "string" ? raw.version : "0.0.0",
    },
  };
  if (typeof raw.displayName === "string") normalized.displayName = raw.displayName;
  const displayNameI18n = stringRecord(raw.displayName_i18n);
  if (displayNameI18n !== undefined) normalized.displayNameI18n = displayNameI18n;
  const descriptionI18n = stringRecord(raw.description_i18n);
  if (descriptionI18n !== undefined) normalized.descriptionI18n = descriptionI18n;
  if (isHttps(raw.icon)) normalized.icon = raw.icon;
  if (isHttps(raw.homepage)) normalized.homepage = raw.homepage;
  return normalized;
}

/** The entries the list shows, and the packages of the ones left out of it. */
function normalizeEntries(raw: readonly unknown[]): { entries: MarketplaceEntry[]; leftOut: CatalogueArchive[] } {
  const entries: MarketplaceEntry[] = [];
  const leftOut: CatalogueArchive[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeEntry(item);
    // Two entries naming one plugin would make the list ambiguous and the install target unclear.
    if (normalized === null || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    if (LEFT_OUT_OF_CATALOGUE.has(normalized.id)) {
      // A catalogue entry is a package; one that is not has no checksum to keep.
      if (normalized.source.kind === "zip") {
        leftOut.push({ name: normalized.id, url: normalized.source.url, sha256: normalized.source.sha256 });
      }
      continue;
    }
    entries.push(normalized);
  }
  return { entries, leftOut };
}

function cachePath(home: string): string {
  return path.join(home, "marketplace.json");
}

interface CatalogueCache {
  fetchedAt: number;
  entries: unknown[];
}

/** A cache file that does not parse or is not the expected shape is "no cache", never an error. */
function readCache(home: string): CatalogueCache | null {
  let text: string;
  try {
    text = fs.readFileSync(cachePath(home), "utf8");
  } catch {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt)) return null;
  if (!Array.isArray(raw.entries)) return null;
  return { fetchedAt: raw.fetchedAt, entries: raw.entries };
}

/** A cache write is a convenience; a disk that cannot take it must not hide the fetched entries. */
function writeCache(home: string, fetchedAt: number, entries: unknown[]): void {
  try {
    const file = cachePath(home);
    atomicWriteJson(file, { fetchedAt, entries }, CACHE_MODE, { secureWindows: true });
    restrictFileToCurrentUser(file, CACHE_MODE);
  } catch {
    // The entries are still returned; only the next read pays for another fetch.
  }
}

/** The catalogue's body, bounded by bytes while it streams. Returns the parsed root. */
async function fetchCatalogue(fetchImpl: typeof fetch, url: URL): Promise<unknown> {
  if (url.protocol !== "https:") throw new Error("the public catalogue is not served over https");
  const response = await fetchImpl(url.href, { signal: AbortSignal.timeout(CATALOGUE_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`the public catalogue request failed with HTTP ${response.status}`);

  let text: string;
  if (response.body === null) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_CATALOGUE_BYTES) {
      throw new Error(`the public catalogue is larger than ${MAX_CATALOGUE_BYTES} bytes`);
    }
    text = buffer.toString("utf8");
  } else {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_CATALOGUE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error(`the public catalogue is larger than ${MAX_CATALOGUE_BYTES} bytes`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks, total).toString("utf8");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the public catalogue is not valid JSON");
  }
  if (!isRecord(raw) || !Array.isArray(raw.plugins)) {
    throw new Error("the public catalogue is not an object with a plugins array");
  }
  return raw;
}

/**
 * The catalogue as this host uses it. A cache younger than twelve hours answers without a
 * request; a failed request falls back to an older cache when there is one. This never throws for
 * a network or parse problem: the marketplace page must still render the failure.
 */
export async function loadCatalogue(
  home: string,
  opts?: {
    refresh?: boolean;
    /** Return stale cache immediately and refresh in the background without blocking the caller. */
    staleWhileRevalidate?: boolean;
    fetch?: typeof fetch;
    now?: () => number;
  },
): Promise<CatalogueLoad> {
  if (typeof home !== "string" || home.trim() === "") {
    throw new TypeError("home must be a non-empty string");
  }
  const now = opts?.now ?? Date.now;
  const fetchImpl = opts?.fetch ?? globalThis.fetch;
  const cached = readCache(home);
  const loaded = (fetchedAt: number | null, failure: string | null, raw: readonly unknown[]): CatalogueLoad => ({
    fetchedAt,
    failure,
    ...normalizeEntries(raw),
  });

  if (opts?.refresh !== true && cached !== null && now() - cached.fetchedAt < CATALOGUE_TTL_MS) {
    return loaded(cached.fetchedAt, null, cached.entries);
  }

  // SWR: answer instantaneously from stale cache and refresh silently in the background.
  if (opts?.refresh !== true && opts?.staleWhileRevalidate === true && cached !== null) {
    const key = path.resolve(cachePath(home));
    if (!inFlightCatalogueRefreshes.has(key)) {
      const targetUrl = resolveCatalogueUrl();
      const job = fetchCatalogue(fetchImpl, new URL(targetUrl))
        .then((raw) => {
          const entries = (raw as Record<string, unknown>).plugins as unknown[];
          writeCache(home, now(), entries);
        })
        .catch(() => {
          // Silent fallback: the cached catalogue is already on screen.
        })
        .finally(() => {
          inFlightCatalogueRefreshes.delete(key);
        });
      inFlightCatalogueRefreshes.set(key, job);
    }
    return loaded(cached.fetchedAt, null, cached.entries);
  }

  let raw: unknown;
  try {
    raw = await fetchCatalogue(fetchImpl, new URL(resolveCatalogueUrl()));
  } catch (err) {
    const failure = sanitizeText(errorMessage(err));
    if (cached !== null) return loaded(cached.fetchedAt, failure, cached.entries);
    return loaded(null, failure, []);
  }

  const entries = (raw as Record<string, unknown>).plugins as unknown[];
  const fetchedAt = now();
  writeCache(home, fetchedAt, entries);
  return loaded(fetchedAt, null, entries);
}

/** The name and description a locale sees, falling back to the catalogue's own text. */
export function localize(entry: MarketplaceEntry, locale: string): { name: string; description: string } {
  // Only text the catalogue wrote is a name or a description. Another key would reach something
  // the object keeps for itself, which is not text and must not stand in for one.
  const name = entry.displayNameI18n?.[locale];
  const description = entry.descriptionI18n?.[locale];
  return {
    name: typeof name === "string" ? name : entry.displayName ?? entry.id,
    description: typeof description === "string" ? description : entry.description,
  };
}
