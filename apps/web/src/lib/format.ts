// SPDX-License-Identifier: Apache-2.0
// Deterministic display formatters for the console (spec 6.9; Odysseus interaction brief).

export const DEFAULT_LOCALE = 'en-US';

export const FORMAT_RELATIVE_MAX_DAYS = 7;

const PLACEHOLDER = '—';

export function formatDateTime(iso: string, now: Date, locale: string = DEFAULT_LOCALE): string {
  const instant = Date.parse(iso);
  if (Number.isNaN(instant)) {
    return PLACEHOLDER;
  }
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(instant));
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function formatRelative(iso: string, now: Date): string {
  const instant = Date.parse(iso);
  if (Number.isNaN(instant)) {
    return PLACEHOLDER;
  }
  const then = new Date(instant);
  const diffMs = now.getTime() - then.getTime();
  if (diffMs < 0) {
    return formatDateTime(iso, now);
  }

  const maxMs = FORMAT_RELATIVE_MAX_DAYS * 24 * 60 * 60 * 1000;
  if (diffMs > maxMs) {
    return formatDateTime(iso, now);
  }

  const diffSeconds = Math.floor(diffMs / 1000);
  if (diffSeconds < 60) {
    return 'just now';
  }

  const todayStart = startOfLocalDay(now);
  const yesterdayStart = new Date(todayStart);
  yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const thenStart = startOfLocalDay(then);

  if (thenStart.getTime() === yesterdayStart.getTime()) {
    return 'yesterday';
  }

  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return `${diffMinutes} min ago`;
  }

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours} h ago`;
  }

  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays} d ago`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return PLACEHOLDER;
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }

  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds} s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    const paddedSeconds = seconds.toString().padStart(2, '0');
    return `${totalMinutes} min ${paddedSeconds} s`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours} h ${minutes} min`;
}

export function formatCost(usd: number): string {
  if (!Number.isFinite(usd)) {
    return PLACEHOLDER;
  }
  if (usd > 0 && usd < 0.01) {
    return '<$0.01';
  }
  return new Intl.NumberFormat(DEFAULT_LOCALE, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(usd);
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) {
    return PLACEHOLDER;
  }
  if (n < 1000) {
    return `${Math.round(n)}`;
  }
  if (n < 1_000_000) {
    const scaled = n / 1000;
    const rounded = Math.round(scaled * 10) / 10;
    return `${rounded}k`;
  }
  const scaled = n / 1_000_000;
  const rounded = Math.round(scaled * 10) / 10;
  return `${rounded}M`;
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) {
    return PLACEHOLDER;
  }
  const percent = ratio * 100;
  return `${percent.toFixed(1)}%`;
}
