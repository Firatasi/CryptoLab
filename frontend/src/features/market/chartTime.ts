import type { TickMarkType, Time } from 'lightweight-charts';
import type { TimezonePreference } from '@/shared/formatting/formatters';

function chartTimeToDate(time: Time): Date | null {
  if (typeof time === 'number') {
    return new Date(time * 1000);
  }
  if (typeof time === 'string') {
    const parsed = new Date(time);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (time && typeof time === 'object' && 'year' in time) {
    return new Date(Date.UTC(time.year, time.month - 1, time.day));
  }
  return null;
}

export function formatChartCrosshairTime(time: Time, timezone: TimezonePreference): string {
  const date = chartTimeToDate(time);
  if (!date) return '';
  if (timezone === 'UTC') {
    return (
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'UTC',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(date) + ' UTC'
    );
  }
  return (
    new Intl.DateTimeFormat('tr-TR', {
      timeZone: 'Europe/Istanbul',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date) + ' TSİ'
  );
}

export function formatChartTickMark(
  time: Time,
  tickMarkType: TickMarkType,
  timezone: TimezonePreference,
): string | null {
  const date = chartTimeToDate(time);
  if (!date) return null;
  const tz = timezone === 'UTC' ? 'UTC' : 'Europe/Istanbul';
  const locale = timezone === 'UTC' ? 'en-GB' : 'tr-TR';
  const kind = tickMarkType as number;

  if (kind === 0) {
    return new Intl.DateTimeFormat(locale, { timeZone: tz, year: 'numeric' }).format(date);
  }
  if (kind === 1) {
    return new Intl.DateTimeFormat(locale, { timeZone: tz, month: 'short' }).format(date);
  }
  if (kind === 2) {
    return new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      day: '2-digit',
      month: 'short',
    }).format(date);
  }
  if (kind === 4) {
    return new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}
