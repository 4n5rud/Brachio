Brachio is a light desktop app for running many coding agents (Claude Code, Codex) side by side, each in its own git worktree. The interface has one job: show which agent needs you, let you answer fast, then get out of the way. It runs on macOS and Windows, in four color themes with light and dark sets, and has to look calm on a 14-inch laptop with eight agents running.

## Principles
1. **Readability first.** When a choice trades looks for legibility, legibility wins. Nothing in the UI is smaller than 12px (`caption`); the app base is 14px (`body`); the terminal is 13px (`terminal`).
2. **Need first.** Everything is ordered by what the person has to do: Needs you, Working, Ready for review, Done. The task list, the board and the status bar all use this order.
3. **Status never relies on color.** Every state has its own glyph shape and a word (see StatusBadge).
4. **Light means light.** Few layers, no blur, no shadows on panels, one animation. Brachio's own memory and CPU stay visible in the StatusBar.
5. **Lay it out, don't explain it.** Order, grouping and size carry meaning. Standing explanation text is not used, except the ApprovalBar hint, form hints and error messages.

## UI design principles
These principles shape every screen. Where a rule and a token disagree, the token wins:
- No eyebrow labels, decorative numbering, slogans or explain-the-screen sentences. A confirm dialog asks a question, lists what is lost and has two buttons: Cancel and a verb.
- Weights stay between 400 and 600. Spacing stays on the 4px scale. No gradients, glows or colored shadows.
- Toasts confirm what just happened and leave after 3s; errors stay until dismissed. Loading shows nothing under 0.3s, then the working arc with words.
- Every user-triggered async action shows pending, then success or failure; a control that was pressed never stays silent. See `async-feedback.md`.
- Repeating motion only for loading: the working arc. Status glyphs and badges never pulse.
- No middle dots or arrows to join phrases in UI text; split them with layout.

## Writing
- English is the source language. Korean is the second locale; Korean strings are written as natural Korean, not translated word for word. Every string lives in the i18n catalog (`ui/src/i18n`), never inline.
- Sentence case everywhere: "Ready for review", "Open PR", "Delete worktree".
- Buttons are verbs that say what happens. Results are past tense ("Pull request opened"). Errors say what went wrong and how to fix it, without apologies: "No branch named mian. Pick one from the list."
- Address the person as "you" only when needed ("Needs you"). Agents are named by product name ("Claude Code wants to run a command").
- Real values over vague ones: "Crashed with exit code 101", "42 uncommitted lines".
- No emoji, no exclamation marks. Times are relative in lists ("now", "6m", "3h", "2d") and absolute in local time in tooltips.
- Join items with layout (rows, columns), not with chains of commas, slashes or arrows.

### Korean UI writing rules
- Titles, column, tab and section labels, buttons, menu items, placeholders and badges are short noun forms with no sentence ending: "확인 필요", "검토 대기", "완료".
- Status, toasts, empty states and short notices end in "~됨", "~없음", "~했습니다" or a plain noun phrase: "하위 작업 생성: {title}", "보관한 작업 없음".
- Help text and confirmations that need a full sentence use the polite "~합니다/~됩니다" style, kept short. Avoid "~해요" unless the line is genuinely conversational.
- Use plain words instead of jargon (인계 승인 → 결과 확인, 의존성 그래프 → 작업 순서도). Keep developer terms users know: 커밋, 브랜치, PR, 워크트리.
- Keep `{placeholders}` intact and never remove a key; the English and Korean catalogs must match.

## Color
- Four color themes, each with a dark and a light set: **Mint** (default, charcoal neutrals), **Lilac** (violet-tinted neutrals), **Sand** (warm paper neutrals, teal accent) and **Contrast** (black and white, for low vision and bright rooms). They are the eight token themes, `mint-dark` to `contrast-light`. The person picks Mode (System, Light, Dark) and a theme in Settings, Appearance (ThemePicker).
- A theme changes surfaces, text, lines, the accent and the focus ring. Status, diff and danger colors keep their meaning in every theme.
- Surfaces step up in this order: `color-canvas` (app ground and sunk fields), `color-panel` (all chrome), `color-raised` (secondary controls, selection), `color-hover`, `color-press`.
- Text: `color-text`, `color-text-2`, `color-text-3`. All three hold 4.5:1 or more on canvas, panel, raised and hover in all eight sets.
- Lines: `color-line` is a decorative hairline; `color-line-strong` is for edges that must be seen (inputs, toggles, kbd, dialog edge) and holds 3:1 everywhere.
- The accent (`color-accent` with `color-accent-ink`) is a fill only: primary button, toggle on, progress, the chosen swatch. Accent text and links use `color-accent-text`; focus uses `color-focus`.
- The brand mint (`color-mint`) belongs to the mascot and the app icon. It never changes with the theme.
- Status colors are for status only: working blue, needs you amber, ready green, error red, neutral grey. Red means an error or a destructive action, nothing else. `color-blocked-bg` and `color-error-bg` tint a notice row, never a whole card.
- Don't tint cards or put icons in colored circles. Emphasis comes from a status edge, a glyph or a word.

### Editor syntax colors

The editor uses `color-syntax-*` tokens against `color-term-bg`. Each role has a light and dark palette shared across Mint, Lilac, Sand and Contrast, keeping code categories recognizable when switching themes. Every foreground is at least 4.5:1; italic comments are at least 3:1. Syntax colors are independent of UI accents and status colors.

| Token suffix | CodeMirror role |
| --- | --- |
| `keyword` | Keywords and Markdown headings (600 weight) |
| `string` | Strings, characters, regular expressions and Markdown code spans |
| `number` | Numbers, booleans, null, atoms and units |
| `comment` | Comments and documentation comments (italic) |
| `type` | Types, classes and namespaces |
| `function` | Function names, definitions and calls |
| `variable` | Variables and variable definitions |
| `property` | Properties, attributes and labels |
| `operator` | Operators and Markdown links (underlined) |
| `punctuation` | Punctuation, brackets, separators and metadata |
| `invalid` | Invalid syntax (wavy underline) |

Token values live in `tokens.json`; run `node scripts/sync-color-tokens.mjs` from the repository root to regenerate color declarations in both `tokens.css` and `ui/src/styles/tokens.css`. The generator preserves the app's additional `color-scheme` declarations. Run `pnpm --dir ui test src/lib/syntax-colors.test.ts` to check all 88 foreground/background pairs using WCAG sRGB relative luminance.

| Theme | Lowest non-comment contrast | Comment contrast |
| --- | ---: | ---: |
| Mint dark | 7.44:1 | 5.59:1 |
| Mint light | 6.28:1 | 4.29:1 |
| Lilac dark | 7.49:1 | 5.63:1 |
| Lilac light | 6.30:1 | 4.31:1 |
| Sand dark | 7.46:1 | 5.60:1 |
| Sand light | 6.33:1 | 4.33:1 |
| Contrast dark | 8.51:1 | 6.39:1 |
| Contrast light | 6.55:1 | 4.47:1 |

## Type
- `sans` is Pretendard Variable, chosen for Korean and Latin in one face; `mono` is JetBrains Mono. Both ship inside the app.
- Interface styles: `title` 18/600, `heading` 15/600, `body` 14/400, `label` 13/500, `caption` 12/400, `group-label` 12/600. Code styles: `meta` 12 mono, `terminal` 13 mono at 1.5.
- Branches, paths, commands, counts and ages are always mono.
- Korean text breaks between words (`word-break: keep-all`).

## Space, size and layout
- A 4px base (`space-1` to `space-8`). Chrome insets are 14px on the left of panels and 18px in content headers.
- Hit targets are 24px minimum and 28px by default (`size-row`). Settings rows are 44px. Brachio is a pointer-first desktop app, so the 44px touch target of the integrated guideline is not applied to buttons; this README wins.
- Dialogs: confirm `size-dialog` 480px, new task 560px, quick open 640px, settings 820px. The inspector widens to `size-inspector-wide` 560px while a diff is side by side.
- Window: `size-titlebar` 40px, `size-statusbar` 24px. Body: sidebar `size-sidebar` 288px, main area, inspector `size-inspector` 360px (Changes, Files, QA, Activity). Both side panels can be hidden (`⌘B`, `⌘⌥B`; Windows `Ctrl+Shift+B`, `Ctrl+Shift+Alt+B`) and the choice is kept. Minimum window 1000 × 600.
- Board view: tiles in `minmax(320px, 1fr)` columns.

## Shape and depth
- Radii: `radius-xs` 4px (kbd, chips), `radius-sm` 6px (buttons), 7px for rows, fields and segmented tracks, `radius-md` 9px (tiles, toasts), `radius-lg` 12px (dialogs).
- Panels are separated by 1px `color-line` hairlines, never by shadow. Only layers above the app (dialogs, toasts, menus) take `shadow-overlay`.

## Reordering
- Projects, tasks and tabs reorder by pointer drag or Alt+arrow. See `drag-reorder.md`.

## Motion
- The working arc is the only repeating animation (1.1s per turn). Status glyphs, badges and dots never pulse or bounce.
- Other motion is short and functional, and it explains a change: where a surface came from. Tokens: `duration-fast` 120ms (hover, toggles), `duration-base` 180ms (menus, popovers, tooltips, dropdowns), `duration-slow` 240ms (dialogs, the palette, panel collapse, the toast stack). `ease-out` is for entering and `ease-in` for leaving; leaving is shorter than entering.
- Menus, popovers, tooltips and dropdowns fade in and move 4px from the side of their anchor. Dialogs, the command palette and the recent tasks switcher fade in and scale from 0.98 to 1.
- Only `transform` and `opacity` animate (and `width` for panel collapse). No spring overshoot, bounce, goo or blur, and nothing repeats. Nothing in the terminal area moves.
- Under `prefers-reduced-motion`, everything stops, the arc included.

## States
Every interactive component defines default, hover, pressed, focus, disabled and loading. Focus is always a 2px `color-focus` ring with a 2px offset. Disabled is opacity 0.45. Loading keeps the size and shows the working arc with words. Lists also define empty, one item, many items, long values and Korean text.

## Iconography
- Brachio's own 16px stroke icons: 1.5px stroke, round caps and joins, drawn on a 16px grid, in `currentColor` (see the Icons group). Sizes come in three steps only: 16px (`icon`, in buttons), 14px (`icon-sm`, beside labels) and 12px (`icon-xs`, in dense meta lines).
- An icon that stands alone sits in an IconButton with an `aria-label`.
- Buttons are quiet by default: toolbar and header actions are ghost buttons or IconButtons; bordered or filled buttons are for primary actions in dialogs and forms.
- The current row of a list (task, file, settings page) carries `data-current` and takes one shared raised surface; no list invents its own selected colour.
- Status uses the six glyphs in StatusBadge, never icons.

## Brand mark
- The mascot is a flat mint brachiosaurus (`color-mint`) with black eyes (`color-brand-charcoal`) and no mouth. It appears in two places only: the app icon (on a charcoal squircle) and the first-run EmptyState.
- Never redraw, outline, animate or recolor it, and never add a mouth or expressions.

## Platforms
- macOS: overlay title bar with the system traffic lights, 80px left inset. Shortcuts use `⌘`.
- Windows: Brachio draws the caption buttons on the right. Shortcuts use `Ctrl`.
- Mode follows the OS by default; the person can force Dark or Light and pick a color theme in Settings, Appearance.

## In the app
- The shared primitives live in `ui/src/components/ui/`, one `.tsx` and one `.css` each: Button, IconButton, Input, Combobox, Menu, Tooltip, Toggle, SegmentedControl, Kbd, PathLink, Dialog, ConfirmDialog, Toast, Notice, EmptyState.
- Open the component catalog with `pnpm --dir ui dev`, then `http://localhost:5173/catalog.html`. It shows every primitive in every state, with a switcher for the 8 themes and for English and Korean, to compare against `components/<Name>/preview.html`. The catalog is a dev-server page only and is not part of `vite build`.
- Confirmations use `confirmDialog()`, errors and results use `pushToast()`; the native `confirm` and `alert` are not used.

## Release checklist

- [x] Check all eight themes in English and Korean.
- [x] Verify the Windows minimum window size.
- [x] Verify all Windows window controls.
- [x] Verify the macOS minimum window size and traffic lights.
- [x] Record the independent review.

The independent review covers the component catalog and the published 0.2.0-rc.7 app. The package checks ran on GitHub-hosted Windows and macOS runners.

| Check | Result |
| --- | --- |
| Eight themes in English and Korean | All 16 catalog combinations applied the expected palette and language at 1000 × 600. The title bar fit in all 32 theme, language and platform combinations. [Catalog record](https://github.com/4n5rud/Brachio/issues/418) |
| Windows minimum window size | The installed app reported a minimum of 1000 × 600 at 96 DPI through Win32. [Windows geometry run](https://github.com/4n5rud/Brachio/actions/runs/47058829910) |
| Windows window controls | The installed app had a 1 px non-client top inset. Accessibility invoked the custom buttons and observed maximize, restore, minimize and close in Win32 on an installer built with the close fix. [Fixed installer run](https://github.com/4n5rud/Brachio/actions/runs/47060029681), [close fix](https://github.com/4n5rud/Brachio/pull/905) |
| macOS minimum window size and traffic lights | The macOS title bar fit with the 80 px inset in the catalog. The installed app exposed all three enabled native traffic lights and clamped an 800 × 450 resize request to 1000 × 600. [macOS native run](https://github.com/4n5rud/Brachio/actions/runs/47060326309) |
