// Unified diffs between agreement versions.

const CONTEXT = 3
const MAX_LINES = 1500 // the comparison is quadratic, so bigger rewrites show as replaced outright

/** [op, line] pairs along a longest common subsequence: -1 removed, 1 added, 0 kept. */
function compare(a, b) {
  const width = b.length + 1
  const common = new Uint16Array((a.length + 1) * width) // common[i * width + j]: LCS of a[i..], b[j..]
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j]
        ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1])
    }
  }
  const out = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push([0, a[i++]]); j++ }
    else if (j === b.length || (i < a.length && common[(i + 1) * width + j] >= common[i * width + j + 1])) out.push([-1, a[i++]])
    else out.push([1, b[j++]])
  }
  return out
}

export function unifiedDiff(oldText, newText, oldName, newName) {
  const a = oldText.split(/\r?\n/)
  const b = newText.split(/\r?\n/)

  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++

  const oldMid = a.slice(head, a.length - tail)
  const newMid = b.slice(head, b.length - tail)
  const tooBig = oldMid.length + newMid.length > MAX_LINES
  const middle = tooBig
    ? [...oldMid.map((l) => [-1, l]), ...newMid.map((l) => [1, l])]
    : compare(oldMid, newMid)

  const same = (line) => [0, line]
  const lines = [...a.slice(0, head).map(same), ...middle, ...a.slice(a.length - tail).map(same)]

  const keep = new Array(lines.length).fill(false)
  lines.forEach(([op], i) => {
    if (op) for (let j = Math.max(0, i - CONTEXT); j <= Math.min(lines.length - 1, i + CONTEXT); j++) keep[j] = true
  })
  if (!keep.includes(true)) return ''

  const out = [`--- ${oldName}`, `+++ ${newName}`]
  let oldLine = 1
  let newLine = 1
  for (let i = 0; i < lines.length;) {
    if (!keep[i]) { oldLine++; newLine++; i++; continue }
    const hunk = []
    const start = [oldLine, newLine]
    for (; i < lines.length && keep[i]; i++) {
      const [op, line] = lines[i]
      hunk.push((op === 1 ? '+' : op === -1 ? '-' : ' ') + line)
      if (op !== 1) oldLine++
      if (op !== -1) newLine++
    }
    out.push(`@@ -${start[0]},${oldLine - start[0]} +${start[1]},${newLine - start[1]} @@`, ...hunk)
  }
  return out.join('\n')
}
