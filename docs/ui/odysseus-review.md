# Odysseus UI review

Records which Odysseus interaction patterns Ambrosio re-implements with original code, which patterns are rejected, and the AGPL and component-stack boundaries for the console.

## Borrowed patterns

Each pattern is re-implemented in original CSS and React; nothing is copied from the Odysseus repository.

| Pattern                         | Rationale                                                                         | Ambrosio realisation                                            |
| ------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Icon rail                       | Persistent primary navigation without consuming horizontal space in the work pane | `IconRail` in `components/layout/`; `04-rail.css`               |
| Collapsible sidebar             | Secondary nav and filters stay reachable but can tuck away for focus              | `Sidebar` in `components/layout/`; `05-sidebar.css`             |
| Chat column                     | Cursor-backed skills stay beside the task without modal stacking                  | `ChatPanel` in `components/ai/`; `09-chat.css`                  |
| Tailed bubbles                  | Distinguish human vs agent turns at a glance in dense threads                     | `ChatMessage` in `components/ai/`; `09-chat.css`                |
| Step timeline with pulsing dots | Long agent runs need live step progress without a full log wall                   | `StreamTimeline` in `components/ai/`; `10-timeline.css`         |
| Floating snappable windows      | Compare diff, graph and notes side by side on large screens                       | `FloatingWindow` in `components/ai/`; `03-layout.css`           |
| Ctrl+K command palette          | Every route and write action stays one chord away                                 | Command palette in AppShell; `13-palette.css`                   |
| Esc cancel                      | Close the topmost layer or abort an in-flight turn without hunting controls       | `lib/shortcuts.ts` + shell focus stack                          |
| Rebindable shortcuts            | Power users remap chords; conflicts are surfaced before save                      | `lib/shortcuts.ts`                                              |
| Theme presets                   | Quick visual refresh without forking component code                               | `lib/theme.ts` + `01-themes.css` (`data-theme`)                 |
| Monospace-forward type          | Code, diffs and payloads read clearly in a dev console                            | `--font-mono` / `--font-body` in `00-tokens.css`; `02-base.css` |
| Playful empty-state copy        | Empty queues feel intentional, not broken                                         | `EmptyState` primitive; `18-utilities.css`                      |

## Rejected patterns

| Pattern                                                 | Reason                                                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No-build SPA with ~150 unbundled modules                | Ambrosio ships a Vite bundle with typed routes and shared primitives; ad-hoc module loading complicates caching, CSP and testing                                                                                                |
| Split stylesheet with `!important` / redeclaration debt | Numbered stylesheets (`00`–`18`) and design tokens avoid cascade wars                                                                                                                                                           |
| Modals without scrim or focus trap                      | Radix Dialog supplies focus trap, dismiss behaviour and accessible roles (`14-dialogs.css`)                                                                                                                                     |
| Particle / animated backgrounds                         | Motion budget goes to functional feedback; respects `prefers-reduced-motion`                                                                                                                                                    |
| Incognito mode                                          | Classification and audit trails are first-class; hiding state conflicts with export and approval gates                                                                                                                          |
| Agent-generated themes                                  | Themes are curated presets with verified contrast, not runtime LLM output                                                                                                                                                       |
| Slash-command easter eggs                               | Command palette lists explicit, documented actions only                                                                                                                                                                         |
| Agent modes without a sandbox                           | Odysseus agent mode has no shell sandbox; interactive work runs through Cursor with scratch workspaces, ask/plan modes where available, and fail-closed hooks; Ambrosio does not expose unsandboxed shell agents in the console |
| shadcn/ui as a drop-in kit                              | Would import opinionated class strings tied to external presets; conflicts with original tokens and AGPL hygiene                                                                                                                |
| Mantine as a full design system                         | Brings layout and theme assumptions Ambrosio does not need; duplicates Radix primitives already on the pinned dependency list                                                                                                   |

## AGPL boundary

Odysseus is licensed **AGPL-3.0**; copying its code would put Ambrosio under the AGPL too. Ambrosio **does not copy** Odysseus source code, CSS, SVG paths, theme JSON, marketing copy, or image assets. Only **interaction patterns** listed above are re-implemented with **original** token names, hex values, theme preset names, and UI copy.

Pattern choices follow the console UX rules: a command palette reaches everything, every AI artifact shows reference chips, every external write shows a confirmation dialog with the exact payload, and controls are semantic and keyboard-accessible. Hex values and theme names used here are defined only in `design-tokens.md` and must not reuse the forbidden Odysseus palette called out there.

## Component stack (accepted)

**Decision:** Radix UI primitives (`@radix-ui/react-dialog`, `dropdown-menu`, `tabs`, `tooltip`, `popover`, `toast`, `switch`, `select`, `scroll-area`, `checkbox`) plus **cmdk**, **lucide-react**, and **original CSS** in the numbered `apps/web/src/styles/` files. Thin React wrappers live under `components/ui/`.

**Rejected:** shadcn/ui (prebuilt class recipes and external aesthetic coupling) and Mantine (parallel system weight).

**Libraries not on the pinned dependency list, and what replaces them:**

| Not used       | Allowed substitute                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| react-rnd      | `FloatingWindow` with pointer-drag and snap logic in `03-layout.css`                                         |
| framer-motion  | CSS transitions and keyframes via `--dur-*` / `--ease-*`; pulse on timeline dots only when motion is allowed |
| KaTeX          | Plain `CodeBlock` + monospace for small formulas; no math renderer                                           |
| Mermaid        | Labelled source text for diagrams (explainers); no diagram runtime in the web bundle                         |
| Shiki / Prism  | `CodeBlock` with token classes from `--syn-*` in `12-markdown.css`                                           |
| JetBrains Mono | `@fontsource/fira-code` as `--font-mono`                                                                     |
| OpenDyslexic   | `@fontsource-variable/inter` for UI chrome; body remains Fira-forward for the console tone                   |

[ADR-0007](../adr/0007-ui-radix-primitives-with-original-css.md) records the component library decision; this review is its input.
