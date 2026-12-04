# Design tokens

Canonical CSS custom properties for the console (`00-tokens.css`, `01-themes.css`, `02-base.css`). Components and styles must use tokens only. Console aesthetics borrow Odysseus interaction ideas without its code or assets (see [odysseus-review.md](odysseus-review.md)).

## Colour roles

Applied on `:root` per theme via `data-theme`. Accent tints use `color-mix(in srgb, var(--c-accent) X%, transparent)` (or equivalent) at **5%, 10%, 20%, 30%** — exposed as:

- `--c-accent-a05`, `--c-accent-a10`, `--c-accent-a20`, `--c-accent-a30`

### Surfaces and chrome

| Token               | Role                   |
| ------------------- | ---------------------- |
| `--c-bg`            | Page background        |
| `--c-surface`       | Primary panel          |
| `--c-surface-2`     | Nested panel / sidebar |
| `--c-raised`        | Elevated card          |
| `--c-border`        | Default border         |
| `--c-border-subtle` | Hairline separators    |
| `--c-input`         | Field background       |

### Text

| Token             | Role                    |
| ----------------- | ----------------------- |
| `--c-text`        | Body text on `--c-bg`   |
| `--c-text-strong` | Headings                |
| `--c-text-muted`  | Secondary copy          |
| `--c-text-faint`  | Tertiary / placeholders |
| `--c-on-accent`   | Text on accent fills    |

### Accent

| Token              | Role                       |
| ------------------ | -------------------------- |
| `--c-accent`       | Primary interactive accent |
| `--c-accent-hover` | Hover accent               |

### Status

| Token         | Role                       |
| ------------- | -------------------------- |
| `--c-success` | Success / passed           |
| `--c-warning` | Warning / attention        |
| `--c-danger`  | Error / destructive        |
| `--c-info`    | Informational links        |
| `--c-live`    | Live / streaming indicator |

### Chat bubbles

| Token             | Role               |
| ----------------- | ------------------ |
| `--c-bubble-user` | Human message fill |
| `--c-bubble-ai`   | Agent message fill |

### Syntax highlighting (`--syn-*`)

| Token           | Role                  |
| --------------- | --------------------- |
| `--syn-bg`      | Code block background |
| `--syn-fg`      | Default code text     |
| `--syn-kw`      | Keywords              |
| `--syn-str`     | Strings               |
| `--syn-cmt`     | Comments              |
| `--syn-fn`      | Functions             |
| `--syn-num`     | Numbers               |
| `--syn-builtin` | Builtins              |
| `--syn-var`     | Variables             |

## Typography

| Token              | Value / notes                                                            |
| ------------------ | ------------------------------------------------------------------------ |
| `--font-mono`      | `"Fira Code", ui-monospace, monospace` (`@fontsource/fira-code`)         |
| `--font-ui`        | `"Inter Variable", system-ui, sans-serif` (`@fontsource-variable/inter`) |
| `--font-body`      | `var(--font-mono)` (monospace-forward body)                              |
| `--fs-2xs`         | `9px`                                                                    |
| `--fs-xs`          | `10px`                                                                   |
| `--fs-sm`          | `11px`                                                                   |
| `--fs-md`          | `12px`                                                                   |
| `--fs-base`        | `13px`                                                                   |
| `--fs-lg`          | `14px`                                                                   |
| `--fs-xl`          | `16px`                                                                   |
| `--fs-2xl`         | `20px`                                                                   |
| `--fs-display`     | `28px`                                                                   |
| `--lh-tight`       | `1.25`                                                                   |
| `--lh-base`        | `1.45`                                                                   |
| `--lh-code`        | `1.55`                                                                   |
| `--fw-regular`     | `400`                                                                    |
| `--fw-medium`      | `500`                                                                    |
| `--fw-semibold`    | `600`                                                                    |
| `--fw-bold`        | `700`                                                                    |
| `--tracking-ui`    | `0.01em` (UI chrome)                                                     |
| `--tracking-label` | `0.06em` (uppercase labels)                                              |

## Spacing (2px base grid)

| Token       | Size                                    |
| ----------- | --------------------------------------- |
| `--sp-0`    | `0`                                     |
| `--sp-1`    | `2px`                                   |
| `--sp-2`    | `4px`                                   |
| `--sp-3`    | `6px`                                   |
| `--sp-4`    | `8px`                                   |
| `--sp-5`    | `10px`                                  |
| `--sp-6`    | `12px`                                  |
| `--sp-8`    | `16px`                                  |
| `--sp-10`   | `20px`                                  |
| `--sp-12`   | `24px`                                  |
| `--sp-16`   | `32px`                                  |
| `--msg-pad` | Chat bubble padding (themed by density) |

## Radii

| Token        | Size                                 |
| ------------ | ------------------------------------ |
| `--r-xs`     | `3px`                                |
| `--r-sm`     | `4px`                                |
| `--r-md`     | `6px`                                |
| `--r-lg`     | `8px`                                |
| `--r-xl`     | `12px`                               |
| `--r-2xl`    | `16px`                               |
| `--r-bubble` | `18px` (chat bubbles, tailed corner) |
| `--r-pill`   | `999px`                              |

## Border widths

| Token         | Size                           |
| ------------- | ------------------------------ |
| `--bw`        | `1px`                          |
| `--bw-stripe` | `3px` (status stripe on cards) |
| `--bw-rail`   | `2px` (icon rail separator)    |

## Shadows and focus

| Token         | Role                                     |
| ------------- | ---------------------------------------- |
| `--sh-1`      | Subtle elevation                         |
| `--sh-2`      | Card elevation                           |
| `--sh-3`      | Raised panel                             |
| `--sh-pop`    | Popover / menu                           |
| `--sh-drawer` | Floating window                          |
| `--ring`      | Focus ring: 1px accent + accent-30% glow |
| `--glass`     | Frosted overlay scrim                    |

## Motion

| Token           | Value                               |
| --------------- | ----------------------------------- |
| `--dur-instant` | `80ms`                              |
| `--dur-fast`    | `150ms`                             |
| `--dur-base`    | `220ms`                             |
| `--dur-slow`    | `320ms`                             |
| `--ease-out`    | `cubic-bezier(0.22, 1, 0.36, 1)`    |
| `--ease-spring` | `cubic-bezier(0.34, 1.56, 0.64, 1)` |

## Z-index layers

| Token        | Layer                              |
| ------------ | ---------------------------------- |
| `--z-window` | `300` (FloatingWindow)             |
| `--z-pop`    | `900` (popover, dropdown, palette) |
| `--z-toast`  | `1000` (toast stack)               |

## Layout sizes

| Token            | Size                      |
| ---------------- | ------------------------- |
| `--rail-w`       | `48px` (IconRail)         |
| `--sidebar-w`    | `240px` (Sidebar)         |
| `--composer-max` | `800px` (chat composer)   |
| `--bubble-max`   | `85%` (message width cap) |
| `--control-h`    | `32px` (buttons, inputs)  |

## Themes (`data-theme` on `<html>`)

Default dark when `data-theme` is omitted: **voyage-dark**. Six presets (original names and hex; **must not** use Odysseus palette values `#282c34`, `#9cdef2`, `#111111`, `#355a66`, `#e06c75` or Odysseus preset names such as midnight, cyberpunk, retrowave, ume, organs, eclipse, porcelain, arcade, monolith, yoyo).

Each theme defines seed `{ bg, text, surface, border, accent }`; all other colour roles derive via `color-mix` from these seeds.

| Theme                   | Seeds (bg / text / surface / border / accent)             | Notes                 |
| ----------------------- | --------------------------------------------------------- | --------------------- |
| `voyage-dark` (default) | `#0f1419` / `#e7ecf2` / `#171e26` / `#2a3441` / `#6cb6ff` | `color-scheme: dark`  |
| `voyage-light`          | `#f4f6f8` / `#1a2332` / `#ffffff` / `#c5d0dc` / `#2563eb` | `color-scheme: light` |
| `harbour-night`         | `#0a1628` / `#d9e6f2` / `#122036` / `#243652` / `#48d1c8` | Teal accent, dark     |
| `ember`                 | `#1a120f` / `#f5ebe6` / `#261a16` / `#3d2c26` / `#f0a050` | Warm dark             |
| `kelp`                  | `#0d1a14` / `#e2f0e8` / `#152620` / `#2a4034` / `#7bc96f` | Green dark            |
| `high-contrast`         | `#000000` / `#ffffff` / `#141414` / `#ffffff` / `#ffcc00` | Body text ≥ 7:1 on bg |

`lib/theme.ts` exposes the same six names for persistence.

## Density (`data-density`)

| Value     | Effect                                   |
| --------- | ---------------------------------------- |
| `compact` | Smaller `--fs-base`, tighter `--msg-pad` |
| `cozy`    | Default balance                          |
| `roomy`   | Larger `--fs-base`, roomier `--msg-pad`  |

## Accessibility and motion rules

Every theme must meet **WCAG 2.2 AA**:

- Normal text (`--c-text`, `--c-text-muted` on `--c-bg`): **≥ 4.5:1**
- Large text and **UI components** (borders on focusable controls vs `--c-bg`): **≥ 3:1**
- **Focus:** `:focus-visible` uses `box-shadow: var(--ring)` on every interactive element; focus is never removed without a visible replacement
- **high-contrast** theme exceeds **7:1** for body text

**`prefers-reduced-motion: reduce`:** pulse loops (timeline dots), shimmer, and slide animations are disabled or reduced to opacity-only; transition durations collapse to ~0 except where required for opacity.

**Tokens only:** colours outside these tokens are forbidden in components and stylesheets except in `00-tokens.css` and `01-themes.css` seed definitions.
