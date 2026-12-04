# ADR-0007: Radix primitives with original CSS

## Status

accepted

## Context and Problem Statement

The Console needs accessible dialogs, menus, and forms without copying Odysseus assets: Odysseus is AGPL-3.0, so Ambrosio may borrow its interaction patterns but never its code, CSS, or assets.

## Decision Drivers

- Odysseus-inspired layout with **original** CSS token stack (`apps/web/src/styles/`)
- No shadcn/ui copy-paste: its prebuilt class recipes would import an external aesthetic
- Radix primitives already on the pinned dependency list
- Agent-produced HTML renders only in a sandboxed frame

## Considered Options

1. **Radix primitives + project CSS** — current `components/ui/`
2. **shadcn/ui on Radix** — popular, but its class recipes conflict with original tokens
3. **Mantine** — not on the approved dependency list
4. **Fork Odysseus** — AGPL conflicts with a permissively licensed core

## Decision Outcome

Chosen option: **Radix UI primitives styled with Ambrosio tokens and layouts**. The console wraps the primitives (dialog, dropdown menu, tabs, tooltip, popover, toast, switch, select, scroll area, checkbox) in thin components under `apps/web/src/components/ui/` and styles them only with the numbered stylesheets and design tokens under `apps/web/src/styles/`. The interaction patterns borrowed and rejected are listed in [odysseus-review.md](../ui/odysseus-review.md). Free-form HTML explainers render only inside a sandboxed frame.

### Consequences

**Good**

- Uses Radix primitives and design tokens only, with no copied Odysseus assets, and keeps the open core free of organisation identifiers
- `ConfirmWriteDialog` and `SandboxedFrame` central to safety UX

**Bad**

- More custom CSS maintenance than an off-the-shelf kit

## Related decisions

- The component stack is settled: Radix primitives, cmdk, lucide-react and original CSS
- Free-form HTML explainers, if enabled, render in a sandboxed iframe whose content security policy blocks network access
- No Odysseus code is copied into Ambrosio
