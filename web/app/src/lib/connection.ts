type Connection = EventTarget & { saveData?: boolean; type?: string };

export function connection(): Connection | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: Connection }).connection;
}

/** Low Data Mode, cellular and personal hotspots as reported by the iOS bridge. */
export function metered(): boolean {
  const link = connection();
  return !!link?.saveData || link?.type === 'cellular';
}
