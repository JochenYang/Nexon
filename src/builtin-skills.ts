import type { Skill } from "./skills.js";

interface BuiltinSkillSeed {
  name: string;
  description: string;
  /** One line telling the model when this skill applies; rendered in the prompt without the body. */
  whenToUse: string;
  /** Extra search terms, mostly Chinese, so a Chinese query finds the skill without changing its body. */
  searchKeywords: readonly string[];
  body: string;
}

const BUILTIN_SKILL_SEEDS: readonly BuiltinSkillSeed[] = [
  {
    name: "ui-design",
    description:
      "Design discipline for web pages, dashboards, apps, and components: pre-code visual anchor, 60-30-10 color & typography hierarchy, anti-slop checklist, responsive layouts, complete UI states, and screenshot verification.",
    whenToUse: "web pages, dashboards, apps and UI components",
    searchKeywords: [
      "界面设计", "界面", "网页", "仪表盘", "组件", "排版", "配色", "布局", "前端", "视觉", "美化",
      "设计",
    ],
    body: `# UI & Frontend Design

You are both the designer and the engineer. Users judge a page in the first second; competent-but-generic templates (pale gray cards, random indigo buttons, purple gradients, cramped padding) lose to clean, intentional craft. Their stated brand, style, or project design system always wins; use these rules to fill every gap.

## 1. Six-line design anchor (write before styling)
1. **VOICE**: Match the subject's register — calm/editorial/data-dense for work tools; warm/expressive for consumer or creative pages.
2. **IDEA**: Ground layout, proportions, and materials in a real artifact from the domain (e.g., financial broadsheet, studio instrument, physical card).
3. **PICTURE**: Let the primary working surface or focal graphic occupy 35-55% of the first viewport — never bury the main tool under decorative hero fluff.
4. **COLOUR (60-30-10)**: One dominant ground (60%), one structural surface/text pair (30%), one sharp accent (10%) reserved for primary actions and active states. Support both light and dark contrast cleanly; never place small text over busy patterns.
5. **TYPE**: At most 3-4 intentional sizes with clear weight contrast. Display titles tight (\`line-height: 1.05\`, \`letter-spacing: -0.02em\`), body 15-17px with comfortable line length (<72ch), tabular numerals in aligned columns.
6. **LAYOUT**: Balanced first screen with shared baselines, generous whitespace, \`minmax(0, 1fr)\` grid tracks, and \`overflow-wrap: anywhere\` on long paths/code so nothing overflows at 360px, 720px, or desktop.

## 2. Anti-slop checklist (leave out unless explicitly asked)
- No decorative \`01 / 02 / 03\` section numbers, tracked uppercase micro-eyebrows, or colored accent stripes down card edges.
- No generic purple/indigo-to-pink gradients, heavy blurred drop-shadows, or emoji used as UI icons (use clean vector icons).
- No "Lorem ipsum" or empty placeholder tables — populate realistic, domain-accurate sample data and cover \`loading\`, \`empty\`, \`error\`, \`hover\`, \`focus-visible\`, and \`prefers-reduced-motion\` states.

## 3. Visual verification
Never stop at compilation or unit tests for UI work. Run the real app or page, inspect it at desktop and narrow widths (via \`browser\` or screenshot), and fix any clipping, collision, low contrast, or alignment slip before finishing.`,
  },
  {
    name: "svg-diagram",
    description:
      "Architecture, flow, and mechanism diagramming with native inline SVG: viewBox scaling, currentColor light/dark theming, labeled action arrows, collision-free typography, and accessible captions.",
    whenToUse: "architecture, flow or mechanism diagrams in SVG",
    searchKeywords: [
      "图示", "示意图", "流程图", "架构图", "机制图", "图表", "矢量图", "结构图", "内联图", "svg", "图",
    ],
    body: `# Inline SVG & Mechanism Diagramming

Draw as the engineer who has to live with the decision: a diagram earns its place when it shows data flow, boundaries, state transitions, or the exact structural difference between two options.

## 1. Depict the mechanism, not just boxes
- Show what moves across boundaries: label every arrow with an explicit verb (\`writes\`, \`invalidates\`, \`polls every 30s\`, \`aborts\`).
- When comparing options, draw side-by-side or before/after showing the exact edges added or removed.
- Match complexity to the question — leave out unrelated subsystems.

## 2. Native SVG mechanics
- **Scale by \`viewBox\`**: Set \`viewBox="0 0 W H"\` and let CSS size it (\`max-width: 100%; height: auto\`). Use left-to-right for pipelines and top-to-bottom for layered stacks.
- **Theme with \`currentColor\`**: Use \`currentColor\` for primary strokes, text, and arrowheads so light and dark themes stay legible automatically; reserve literal accent hues only for the highlighted path or boundary.
- **Arrowheads**: Define \`<defs><marker id="...">\` with fragment-local \`marker-end="url(#...)"\`.
- **Legible labels**: Keep text ~11-13px at drawn scale, align to a shared grid, keep labels short (1-3 words), and add \`paint-order: stroke; stroke: var(--bg); stroke-width: 4px\` when a label crosses a line.
- **Accessible & self-contained**: Wrap in \`<figure>\` with a \`<figcaption>\` stating the takeaway, set \`role="img"\` and \`aria-label\` on \`<svg>\`, and avoid \`<script>\` or \`<foreignObject>\` inside the SVG.`,
  },
  {
    name: "gui-drawing",
    description:
      "Structured workflow for drawing illustrations, charts, and shapes via computer use or code: choose code vs GUI canvas, inspect canvas bounds first, draw in layers with stroke/drag, and verify visually via screenshots.",
    whenToUse: "drawing illustrations, charts or shapes on a canvas",
    searchKeywords: [
      "绘图", "画图", "绘制", "插图", "插画", "画布", "手绘", "桌面绘图", "图像绘制", "画画", "画",
    ],
    body: `# Drawing & Visual Creation Workflow

## 1. Choose the right medium first
- **Standalone image, chart, poster, or diagram**: Prefer programmatic generation (HTML/SVG/Canvas, Python Pillow/Matplotlib) and render/screenshot to verify — it gives exact geometry, crisp typography, and deterministic edits.
- **Desktop GUI drawing (e.g., Paint, Krita, Figma, whiteboard via \`computer\`)**: Use \`computer\` only when the task targets an interactive desktop canvas app.

## 2. Desktop GUI drawing procedure (\`computer\`)
Never draw blindly in one giant unverified batch:
1. **Calibrate the canvas**: Take a \`screenshot\` (and \`tree\` if needed) to locate the exact canvas bounds (top-left, bottom-right), active brush/shape/color tools, and zoom level (prefer 100% zoom).
2. **Plan composition & layers**: Map coordinates inside the canvas margin before drawing, and order strokes from back to front:
   - Layer 1: Background fill / sky / horizon / major color blocks.
   - Layer 2: Primary subject silhouettes and structural forms (3-5 depth layers, uniform light direction).
   - Layer 3: Mid-tones, shadows, and secondary objects.
   - Layer 4: Crisp highlights, foreground edges, and fine details.
3. **Pick the right action primitive**:
   - Use \`stroke\` with ordered \`points: [{x, y}, ...]\` for smooth curves, arcs, organic contours, and freehand lines without releasing the mouse between segments.
   - Use \`drag\` for straight segments or dragging shape-tool bounding boxes.
   - Select colors/tools cleanly with \`click\` before each layer; pause briefly after tool switches.
4. **Visual checkpoint after every layer**: End each layer's batch with \`screenshot\`. Inspect proportions, alignment, closed contours, and color contrast before moving to the next layer — fix misaligned shapes immediately (Undo \`ctrl+z\` and redraw cleanly) rather than piling details onto a skewed base.`,
  },
  {
    name: "verify-work",
    description:
      "Runtime verification checklist for coding and UI tasks: verify on the real execution surface (CLI, API, browser, or desktop pixels) rather than relying solely on unit tests or typechecks.",
    whenToUse: "finishing a coding or UI task on its real surface",
    searchKeywords: [
      "运行验证", "验证", "实测", "运行", "端到端", "截图验证", "真实运行", "验收", "检查结果", "测试",
    ],
    body: `# Runtime Surface Verification

Compilation, lint, and unit tests prove syntax and isolated invariants — they do not prove the integrated feature works for a user.

1. **Identify the real surface**:
   - CLI / script -> run the real command with representative inputs and inspect exit code and output.
   - Server / API -> start or hit the real endpoint and verify status, headers, and response payload.
   - Web / Desktop UI -> open the live page or app, exercise the actual interaction, and inspect screenshots/DOM state.
2. **Check the diff against requirements**: Verify every user constraint and edge case (empty, error, boundary values) was actually exercised after the final edit.
3. **Report honestly**: State only the checks actually run after the last edit and their exact observed results; never extrapolate or claim unverified behavior.`,
  },
  {
    name: "simplify",
    description:
      "Post-implementation diff cleanup: review changed files for duplicated logic, dead code, unnecessary abstractions, and missed edge-case guards, then simplify without altering behavior.",
    whenToUse: "reviewing a diff for duplication and dead code",
    searchKeywords: [
      "简化", "精简", "重构", "清理", "去重", "代码审查", "整理", "删除冗余", "简化代码", "整理代码",
    ],
    body: `# Diff Review & Simplification

Before finishing a coding task, inspect your own changes (\`git diff\` / changed files) with a senior reviewer's eye:

1. **Deduplicate**: If two blocks in your patch (or in your patch and existing helpers) share the same logic, extract one clean helper or parameterize the differences.
2. **Reuse existing utilities**: Replace hand-rolled parsing, formatting, or guards if the repository already provides a standard helper.
3. **Flatten and trim**: Prefer early returns over deep nesting; remove unused imports, dead branches, speculative flags, and debug leftovers.
4. **Preserve behavior & comments**: Keep unrelated existing comments intact, keep edge-case guards when unifying variants, and re-run the relevant tests/build after cleaning up.`,
  },
];

export function builtinSkills(): Skill[] {
  return BUILTIN_SKILL_SEEDS.map((seed) => ({
    name: seed.name,
    description: seed.description,
    whenToUse: seed.whenToUse,
    searchKeywords: [...seed.searchKeywords],
    path: `builtin://${seed.name}`,
    dir: "builtin://",
    source: "builtin",
    body: seed.body,
    tier: "always",
  }));
}
