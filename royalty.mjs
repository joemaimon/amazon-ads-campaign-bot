export function readRoyalty(row) {
  const value = row['Royalty rate']?.trim()
  const rate = Number(value)
  if (!value || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new Error('A verified royalty rate from 0 to 1 is required for each SKU')
  }
  return rate
}
