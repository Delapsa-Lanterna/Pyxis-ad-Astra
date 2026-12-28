const sizeFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

export function fileSize(bytes: number | null) {
  if (bytes === null) return '—';
  const unit = Math.min(3, bytes === 0 ? 0 : Math.floor(Math.log(bytes) / Math.log(1024)));
  return sizeFormat.format(bytes / 1024 ** unit) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
}
