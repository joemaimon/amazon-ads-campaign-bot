import { readFileSync } from 'node:fs'

export function readCsv(path, required, allowEmpty = false, headerMarker = null) {
  let source = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  if (headerMarker) {
    const offset = source.split(/\r?\n/).findIndex(line => line.startsWith(headerMarker))
    if (offset < 0) throw new Error(path + ': expected report header was not found')
    source = source.split(/\r?\n/).slice(offset).join('\n')
  }
  const records = []
  let cells = [], value = '', quoted = false, closed = false
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') { value += c; i++ }
      else if (c === '"') { quoted = false; closed = true }
      else value += c
    } else if (c === '"' && value === '' && !closed) quoted = true
    else if (c === ',' || c === '\n' || c === '\r') {
      cells.push(value); value = ''; closed = false
      if (c === ',') continue
      if (c === '\r' && source[i + 1] === '\n') i++
      if (cells.some(Boolean)) records.push(cells)
      cells = []
    } else {
      if (closed || c === '"') throw new Error(path + ': invalid CSV quotation')
      value += c
    }
  }
  if (quoted) throw new Error(path + ': unterminated CSV quote')
  if (cells.length || value || closed) records.push([...cells, value])
  const headers = records.shift()?.map(cell => cell.trim()) ?? []
  if (new Set(headers).size !== headers.length || required.some(key => !headers.includes(key))) {
    throw new Error(path + ': expected columns ' + required.join(', '))
  }
  if (!records.length && !allowEmpty) throw new Error(path + ': export contains no data')
  return records.map((row, index) => {
    if (row.length !== headers.length) throw new Error(path + ': unexpected columns on row ' + (index + 2))
    return Object.fromEntries(headers.map((name, i) => [name, row[i].trim()]))
  })
}
