// Both the delivery rule and the console preview use the configured offset, independent of the OS timezone.
export function parseClockMinute(clock: string): number {
  const [hour, minute] = clock.split(':').map(Number) as [number, number];
  return hour * 60 + minute;
}

export function utcMinuteOfDayAt(epochMs: number): number {
  const totalMinutes = Math.floor(epochMs / 60_000);
  return ((totalMinutes % 1440) + 1440) % 1440;
}

export function minuteAtOffset(utcMinute: number, offset: number): number {
  return (((utcMinute + offset) % 1440) + 1440) % 1440;
}

export function inQuietWindow(start: number, end: number, minute: number): boolean {
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function deferInterrupt(quiet: boolean, allowUrgent: boolean, urgent: boolean): boolean {
  return quiet && !(allowUrgent && urgent);
}
