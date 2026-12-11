# Notice

The Electron shell under `desktop/` (`main.js`, `preload.js`, `notice*`, `recovery.js`) is derived from
[microsoft/FreeHand](https://github.com/microsoft/FreeHand)'s `desktop/`, used under the MIT License:

```
MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The page under `desktop/renderer/` is Nexon's own React application. Its agent components
(`prompt-input`, `message`, `tool-result`, `tool-approval`, `code-block` and their helpers under
`src/components/agents` and `src/components/motion`) are installed from the
[beUI](https://beui.dev) shadcn registry, MIT licensed, and keep their upstream licence headers.
The terminal panel renders with `@xterm/xterm` and `@xterm/addon-fit` (both MIT licensed, bundled
into the page). The Nexon name, mark, splash and icon are original to this project.

## Fonts

The page bundles **MiSans** and **MiSans Latin** (Xiaomi HyperOS fonts), copied unchanged from the
publisher's archive at https://hyperos.mi.com/font/zh/ and used under Xiaomi's free commercial-use
licence. They are not modified, subset or redistributed on their own; they ship only as part of this
application. The licence requires this notice: this software uses the MiSans font.

## Third-party provider marks

The provider picker shows an icon for each built-in provider. The icon assets and the record of
where they came from are taken from the ZCode repository: `packages/ui/src/assets/provider-icons/`
and its `model-provider-logo-sources.json`.

| Brand | Owner | Source |
| --- | --- | --- |
| OpenRouter | OpenRouter | https://openrouter.ai/brand/logos/transparent/glyph/svg/glyph-grape-square.svg |
| OpenCode | OpenCode | https://opencode.ai/brand |
| Start Plan | User-provided asset | `user-provided:icon_512.png` |
| Z.AI | Z.AI | `repository:packages/desktop/build/icons/128x128.png` |
| BigModel | BigModel | `repository-existing:logo-bigmodel.svg` |
| Moonshot Kimi | Moonshot AI | https://raw.githubusercontent.com/MoonshotAI/Branding-Guide/67b20b1315f96d05f3192b24050635745abd3d90/scenarios/03-icon-without-kimi/kimi-icon-right-angle.png |
| MiniMax | MiniMax | https://file.cdn.minimax.io/public/MiniMax_Logo.zip |
| DeepSeek | DeepSeek | https://github.com/deepseek-ai.png?size=512 |
| Alibaba Model Studio | Alibaba Cloud | https://github.com/aliyun.png?size=512 |
| Xiaomi MiMo | Xiaomi MiMo | https://platform.xiaomimimo.com/static/logo.5c3d18dc51d9cbea.jpg |
| OpenAI | OpenAI | https://images.ctfassets.net/j22is2dtoxu1/intercom-img-d177d076c9a5453052925143/49d5d812b0a6fcc20a14faa8c629d9fb/icon-ios-1024_401x.png |
| Anthropic | Anthropic | https://cdn.prod.website-files.com/67ce28cfec624e2b733f8a52/67d31dd7aa394792257596c5_webclip.png |
| xAI | xAI | https://avatars.githubusercontent.com/u/130314967?v=4 |
| Tencent Cloud | Tencent Cloud | https://github.com/TencentCloud.png?size=80 |
| Volcano Engine | volcengine | https://github.com/volcengine.png?size=80 |
| StepFun | stepfun-ai | https://github.com/stepfun-ai.png?size=80 |
| SiliconFlow | siliconflow | https://github.com/siliconflow.png?size=80 |

Sources written as `user-provided:` or `repository:` are references from ZCode's own source list
(a user-supplied image, or a path inside the ZCode repository), not public URLs.

Each mark is the property of its owner and is used here only to identify the corresponding
provider. These marks are third-party trademarks; no licence to them is granted by this project,
and the ZCode repository does not declare one either. ZCode's `LICENSE` is Apache-2.0 and covers
its code only, and its `NOTICE.md` and `THIRD-PARTY-NOTICES.md` list no logo permissions. Anyone
redistributing this application is responsible for confirming the right to use each mark.

Separately, the built-in provider catalogue (provider names and API endpoints) is a static
snapshot of ZCode's `config/provider/zcode-builtin.json`; that repository is Apache-2.0 licensed.
The snapshot is not updated from ZCode's remote configuration.
