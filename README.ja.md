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
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b>日本語</b> · <a href="README.ko.md">한국어</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a>
</p>

# Nexon

**自律して動き、あなたが舵を取る。**

Nexon はあなたと並んで働くパーソナルエージェントおよびデスクトップワークベンチです。実際の作業空間で意図を理解し、段取りを立て、タスクを前進させながら、思考・変更・境界のすべてを明確に保ちます。

残すのは短い記述的なプロンプトとモデルが自分で管理するコンテキスト。加えるのは、キーボードの前にいる人のための作業台です。プロジェクト別にまとめた会話、コンポーザーで選ぶプロバイダーとモデル、実行前に止める権限モード、そして各ターンの変更の記録。

## 考え方

一般的なハーネスは戦略ルール、数十のツール、固定のタイムアウト、自動圧縮を組み込みます。最先端モデルにとってそれは檻になります。Nexon のルールは次のとおりです。

> 判断はモデルに委ねる。意図を確かな成果へ。最終決定はあなたに。

| 判断 | Nexon |
|---|---|
| タスクの進め方 | 記述的なプロンプトのみ、**ルールなし** |
| 使うツール | 作業に必要なツール：`bash`、`read`、`write`、`edit`、`grep`、`find`、`fetch`、`websearch`、`browser`、`code`、`plugin` などの組み込みツールと、必要に応じて読み込むスキル・サブエージェント・MCP |
| コマンドの実行時間 | モデルが呼び出しごとに `timeout_s` を設定 |
| コンテキストに残すもの | モデルが `transcript.json` を自分で編集し、ハーネスが採用 |
| コンテキストが長すぎるとき | プロバイダーのエラー、続いて決定的な圧縮と再試行 |

カーネルは薄いラッパーではなく、成熟した完全なランタイムです。現実の作業を完了するために必要なツール、コンテキスト管理、権限の境界、拡張ポイントを備えています。Nexon が加えるのは、モデル自身にはできないことを一つずつです。停止されること、リクエストが拒否された理由を教えられること、プロジェクトの `AGENTS.md` を読むこと、サブタスクを新しいコンテキストに渡すこと、そしてワークフローをプラグインとしてまとめること。

## 得られるもの

- **カーネル** — ひとつの ReAct ループ、モデル管理のトランスクリプト、独立したプロセスグループで動く本物の bash、読み取りだけの空回りを終わらせる stall guard、コンテキスト溢れ時の圧縮。
- **デスクトップアプリ** — ローカルサービスを包む Electron ウィンドウ：React + beUI のページ、自前のタイトルバー、会話サイドバー、コンポーザーのパネル、ターミナル、ブラウザー、右側のツール。
- **プロバイダー** — Anthropic Messages、Chat Completions、Responses を一つのプロフィール一覧で扱える。キーはアクセス制限されたファイルに保存。モデル単位のテスト、モデル探索。
- **権限モード** — Plan、Confirm changes、Autonomous、Full access。承認は会話内のカードで提示され、単発・定期実行にはフォルダー信頼ゲートがある。
- **サブエージェントと Agent Teams** — 独自コンテキストの一回限りの委任と、共有 worktree を使う永続的な Lead/Worker 協働。
- **拡張** — スキル、フック、コマンド、MCP サーバー、プラグインをひとまとまりとしてインストール可能。詳細は [docs/plugins.md](docs/plugins.md)。
- **メモリ、スケジュール、SSH、内蔵ブラウザー** — 会話をまたぐメモリ、定期実行、リモート接続、ログイン状態を保持し `browser` ツールで操作するブラウザーパネル。

## クイックスタート

```bash
npm run setup          # ルートとレンダラーの依存関係をインストール
npm run build          # TS を dist/ にコンパイルし、ページを desktop/renderer/dist にビルド
npm run desktop        # nexon web を包む Electron ウィンドウ
npm run desktop:smoke  # ヘッドレス確認：ページを読み込み、JSON を一行出力
```

アプリはローカルサービスを `nexon web --background` に依頼します。健全なデーモンを再利用するか新しく起動し、終了時には自分が起動したデーモンだけを止めます。セッションは `~/.nexon`（`NEXON_HOME`）に一つずつ保存され、同じフォルダーは `nexon --session DIR --resume` でも使えます。

`NEXON_HOME` は Windows ACL を明示的に設定できるボリューム（NTFS または ReFS。`icacls` を無視する FAT/exFAT やネットワーク共有は不可）にある必要があります。`web.json` にサービストークンが入っており、現在のアカウントに制限できない場合は Nexon がサービスの起動を拒否します。

### CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # 単発タスク
nexon web --background                                                     # ページ用サービス
nexon stats [--json]        # プロジェクトごとのセッション、ターン、トークン、コスト
nexon doctor [--network]    # 設定、キー変数、git、ディスク、エンドポイント
nexon gc [--older-than N] [--apply]   # 既定は dry-run。--apply で削除
nexon update [--offline]    # 報告のみ、インストールしない
nexon                       # ターミナルが許せば対話型 TUI
```

デスクトップアプリは `NEXON_HOME` のプロバイダープロフィールからエンドポイントとキーを読みます。単発 CLI と TUI は代わりに JSON 設定を読みます（`--help` 参照）。API キーは**決して**設定に保存されず、`apiKeyEnv` が指す環境変数から読みます。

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

`maxTurns` は 1 メッセージのモデルループに任意でかける上限です。`0`（既定）は上限なしで、完了・停滞・設定した予算到達まで実行します（`--max-turns N` で 1 回ごとに設定）。

### テスト

```bash
npm test                  # 全テスト（実際のモデルを使う integration を含む）
npm run test:unit         # カーネル単体テスト、モックプロバイダー、ネットワークなし
npm run test:server       # ページの HTTP/SSE 経路、スクリプト化モデル
npm run test:integration  # 設定済みエンドポイントで実際のモデル
```

全コマンド一覧、テスト範囲、パッケージングの詳細は [docs/development.md](docs/development.md) を参照してください。

### パッケージング

```bash
npm run pack:dir     # 展開済みビルド -> release/win-unpacked
npm run dist:win     # NSIS + zip（CSC_LINK/CSC_KEY_PASSWORD 未設定なら未署名）
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

自動更新は `electron-updater` で組み込まれており、`electron-builder.yml` に `publish` フィードが設定されている場合のみ確認します。詳細は [docs/development.md](docs/development.md#release-workflow)。

## ドキュメント

| ドキュメント | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | ドキュメント索引と唯一の情報源の一覧 |
| [docs/architecture.md](docs/architecture.md) | カーネルとデスクトップの構成、権限モデル、実行時挙動、セキュリティ、パッケージ制約 |
| [docs/development.md](docs/development.md) | セットアップ、ビルド、テスト、パッケージング、リリース確認とワークフロー |
| [docs/plugins.md](docs/plugins.md) | プラグインマニフェストと拡張ポイント |
| [design.md](design.md) | ビジュアルシステム：トークン、タイプスケール、モーション、コンポーネント、ページ仕様、QA チェックリスト |
| [docs/plans/README.md](docs/plans/README.md) | タスク計画の状態索引 |
| [AGENTS.md](AGENTS.md) | 本リポジトリで作業するエージェントの入口と赤線 |

## セキュリティ

Nexon に**サンドボックスはありません**。bash はあなたの権限で動作します。環境変数フィルターは既定でトークンをコマンド出力に漏らさないようにしますが、それは衛生上の配慮であって境界ではありません。信頼できないタスクはコンテナーや VM で実行してください。権限モード、フォルダー信頼ゲート、認証情報の扱い、`.nexon/` の隔離については [docs/architecture.md](docs/architecture.md#security) を参照してください。

## ライセンス

MIT — [LICENSE](LICENSE) を参照。サードパーティのコンポーネント、アイコン、フォントのクレジットは [desktop/NOTICE.md](desktop/NOTICE.md) にあります。
