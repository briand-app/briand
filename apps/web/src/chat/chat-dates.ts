// Compare local calendar days, including across daylight saving boundaries.
export function dayNumber(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

const dateLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

export function chatDayLabel(date: Date, today: number) {
  const daysAgo = today - dayNumber(date);
  if (!Number.isFinite(daysAgo)) return '';
  if (daysAgo === 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  return dateLabel.format(date);
}
