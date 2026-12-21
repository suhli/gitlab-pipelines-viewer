export type StatusTone = 'success' | 'failed' | 'running' | 'pending' | 'canceled' | 'manual' | 'other';

export function getStatusTone(status: string): StatusTone {
  const s = status.toLowerCase();
  if (s === 'success') {return 'success';}
  if (s === 'failed') {return 'failed';}
  if (s === 'running' || s === 'preparing') {return 'running';}
  if (s === 'pending' || s === 'created' || s === 'waiting_for_resource' || s === 'scheduled') {
    return 'pending';
  }
  if (s === 'canceled' || s === 'cancelled' || s === 'skipped') {return 'canceled';}
  if (s === 'manual') {return 'manual';}
  return 'other';
}

export function formatTimestamp(isoString?: string | null, locale?: string): string {
  if (!isoString) {return '';}
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {return '';}
  try {
    return date.toLocaleString(locale || undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch {
    return date.toISOString().slice(0, 19).replace('T', ' ');
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {return `${bytes} B`;}
  if (bytes < 1024 * 1024) {return `${(bytes / 1024).toFixed(1)} KB`;}
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
