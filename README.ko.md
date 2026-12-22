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
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <b>한국어</b> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a>
</p>

# Nexon

**자율적으로 실행하고, 당신이 이끕니다.**

Nexon은 당신과 나란히 일하는 개인 에이전트이자 데스크톱 워크벤치입니다. 실제 작업 공간에서 의도를 파악하고 단계를 설계해 일을 진척시키며, 모든 사고와 변경, 경계를 투명하게 당신의 통제 아래 둡니다.

남기는 것은 짧은 서술형 프롬프트와 모델이 스스로 관리하는 컨텍스트이고, 더하는 것은 키보드 앞에 앉은 사람을 위한 작업대입니다. 프로젝트별로 묶인 대화, 입력창에서 고르는 provider와 모델, 실행 전에 멈추는 권한 모드, 그리고 매 턴의 변경 기록.

## 생각

주류 harness는 전략 규칙, 수십 개의 도구, 고정 타임아웃, 자동 압축을 내장합니다. 최전선 모델에게는 그것이 우리가 됩니다. Nexon의 원칙은 이렇습니다.

> 판단은 모델에게 맡기고, 아이디어를 실제 결과로 옮기며, 결정권은 늘 당신에게 둡니다.

| 결정 | Nexon |
|---|---|
| 작업 진행 방식 | 서술형 프롬프트만, **규칙 없음** |
| 사용 도구 | 작업에 필요한 도구: `bash`, `read`, `write`, `edit`, `grep`, `find`, `fetch`, `websearch`, `browser`, `code`, `plugin` 같은 내장 도구와 필요에 따라 불러오는 스킬·하위 에이전트·MCP |
| 명령 실행 시간 | 모델이 호출마다 `timeout_s`를 설정 |
| 컨텍스트에 남는 것 | 모델이 `transcript.json`을 직접 편집하고 harness가 그것을 채택 |
| 컨텍스트가 너무 길 때 | provider 오류, 이어서 결정적 압축과 재시도 |

커널은 얇은 래퍼가 아니라 성숙하고 완전한 런타임입니다. 실제 작업을 끝내는 데 필요한 도구, 컨텍스트 관리, 권한 경계, 확장 지점을 갖추고 있습니다. Nexon이 더하는 것은 모델 스스로 할 수 없는 것들입니다. 멈춰지기, 요청이 왜 거부됐는지 알려받기, 프로젝트의 `AGENTS.md` 읽기, 새로운 컨텍스트로 하위 작업 넘기기, 그리고 워크플로를 플러그인으로 묶기.

## 무엇을 얻는가

- **커널** — ReAct 루프 하나, 모델이 관리하는 transcript, 독립 프로세스 그룹에서 실행되는 진짜 bash, 읽기 전용 맴돌기를 끝내는 stall guard, 컨텍스트 초과 시의 압축.
- **데스크톱 앱** — 로컬 서비스를 감싸는 Electron 창: React + beUI 페이지, 자체 타이틀 바, 대화 사이드바, 입력창 패널, 터미널, 브라우저, 오른쪽 도구들.
- **Provider** — Anthropic Messages, Chat Completions, Responses를 하나의 프로필 목록에서 다룹니다. 키는 접근이 제한된 별도 파일에 보관합니다. 모델별 테스트, 모델 탐색.
- **권한 모드** — Plan, Confirm changes, Autonomous, Full access. 승인은 대화 속 카드로 표시되고, 일회성·예약 실행에는 폴더 신뢰 게이트가 있습니다.
- **하위 에이전트와 Agent Teams** — 독립 컨텍스트의 일회성 위임과 공유 worktree를 쓰는 지속적인 Lead/Worker 협업.
- **확장** — 스킬, 훅, 명령, MCP 서버, 플러그인을 한 단위로 설치할 수 있습니다. [docs/plugins.md](docs/plugins.md) 참고.
- **메모리, 예약, SSH, 내장 브라우저** — 세션을 넘는 메모리, 예약 실행, 원격 연결, 로그인 상태가 유지되고 `browser` 도구가 조작하는 브라우저 패널.

## 빠른 시작

```bash
npm run setup          # 루트와 렌더러 의존성 설치
npm run build          # TS를 dist/로 컴파일하고 페이지를 desktop/renderer/dist로 빌드
npm run desktop        # nexon web을 감싸는 Electron 창
npm run desktop:smoke  # 헤드리스 확인: 페이지를 로드하고 JSON 한 줄 출력
```

앱은 로컬 서비스를 `nexon web --background`에 요청합니다. 건강한 데몬을 재사용하거나 새로 시작하고, 종료할 때 자기가 시작한 데몬만 멈춥니다. 세션은 `~/.nexon`(`NEXON_HOME`)에 세션마다 폴더 하나로 저장되며, 같은 폴더를 `nexon --session DIR --resume`으로도 열 수 있습니다.

`NEXON_HOME`은 Windows ACL을 명시적으로 적용할 수 있는 볼륨(NTFS 또는 ReFS. FAT/exFAT나 `icacls`를 무시하는 네트워크 공유는 안 됨)에 있어야 합니다. `web.json`에 서비스 토큰이 있고, 현재 계정으로 제한할 수 없으면 Nexon은 서비스 시작을 거부합니다.

### CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # 일회성 작업
nexon web --background                                                     # 페이지 서비스
nexon stats [--json]        # 프로젝트별 세션, 턴, 토큰, 비용
nexon doctor [--network]    # 설정, 키 변수, git, 디스크, 엔드포인트
nexon gc [--older-than N] [--apply]   # 기본 dry-run; --apply만 삭제
nexon update [--offline]    # 보고만 하고 설치하지 않음
nexon                       # 터미널이 허락하면 대화형 TUI
```

데스크톱 앱은 `NEXON_HOME`의 provider 프로필에서 엔드포인트와 키를 읽습니다. 일회성 CLI와 TUI는 대신 JSON 설정을 읽습니다(`--help` 참고). API 키는 **절대** 설정에 저장되지 않으며 `apiKeyEnv`가 가리키는 환경 변수에서 읽습니다.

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

`maxTurns`는 한 메시지의 모델 루프에 걸 수 있는 선택적 상한입니다. `0`(기본)은 상한 없음이며, 완료되거나 맴돌거나 설정한 예산에 닿을 때까지 실행합니다(`--max-turns N`으로 실행마다 설정).

### 테스트

```bash
npm test                  # 모든 테스트, 실제 모델 integration 포함
npm run test:unit         # 커널 단위 테스트, 모의 provider, 네트워크 없음
npm run test:server       # 페이지 HTTP/SSE 경로, 스크립트화 모델
npm run test:integration  # 설정된 엔드포인트로 실제 모델
```

전체 명령 목록, 테스트 범위, 패키징 세부는 [docs/development.md](docs/development.md)를 참고하세요.

### 패키징

```bash
npm run pack:dir     # 풀린 빌드 -> release/win-unpacked
npm run dist:win     # NSIS + zip (CSC_LINK/CSC_KEY_PASSWORD 없으면 미서명)
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

자동 업데이트는 `electron-updater`로 연결되어 있으며 `electron-builder.yml`에 `publish` 피드가 설정된 경우에만 확인합니다. 자세한 내용은 [docs/development.md](docs/development.md#release-workflow).

## 문서

| 문서 | 내용 |
|---|---|
| [docs/README.md](docs/README.md) | 문서 인덱스와 유일한 정보원 목록 |
| [docs/architecture.md](docs/architecture.md) | 커널과 데스크톱 계층, 권한 모델, 런타임 동작, 보안, 패키징 제약 |
| [docs/development.md](docs/development.md) | 설치, 빌드, 테스트, 패키징, 릴리스 확인과 워크플로 |
| [docs/plugins.md](docs/plugins.md) | 플러그인 매니페스트와 확장 지점 |
| [design.md](design.md) | 비주얼 시스템: 토큰, 타입 스케일, 모션, 컴포넌트, 페이지 규격, QA 체크리스트 |
| [docs/plans/README.md](docs/plans/README.md) | 작업 계획 상태 인덱스 |
| [AGENTS.md](AGENTS.md) | 이 저장소에서 작업하는 에이전트의 입구와 규칙 |

## 보안

Nexon에는 **샌드박스가 없습니다**: bash는 사용자의 권한으로 실행됩니다. 환경 변수 필터는 기본적으로 토큰이 명령 출력에 새지 않게 하지만 그것은 위생이지 경계가 아닙니다. 신뢰할 수 없는 작업은 컨테이너나 VM에서 실행하세요. 권한 모드, 폴더 신뢰 게이트, 자격 증명 처리, `.nexon/` 격리는 [docs/architecture.md](docs/architecture.md#security)에 있습니다.

## 라이선스

MIT — [LICENSE](LICENSE) 참고. 제3자 컴포넌트, 아이콘, 폰트 출처는 [desktop/NOTICE.md](desktop/NOTICE.md)에 있습니다.
