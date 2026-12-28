// 사용법  node test/layout.mjs ../orca
// 설치된 Orca 개발 의존성과 실제 패치 모듈을 사용한다. 앱과 브라우저는 열지 않는다.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { existsSync } from 'node:fs'

if (process.argv.length !== 3)
  throw new Error('사용법  node test/layout.mjs <패치한 Orca 소스 루트>')
const root = resolve(process.argv[2])
const modulePath = 'src/renderer/src/components/tab-group/tab-group-sash-reset.ts'
if (!existsSync(join(root, modulePath))) throw new Error('먼저 Orca 소스에 패치를 적용하세요.')
const fromOrca = createRequire(join(root, 'package.json'))
const { buildSync } = fromOrca('esbuild')
const { Window } = fromOrca('happy-dom')
const { outputFiles } = buildSync({
  stdin: {
    contents: `
      export { tabGroupSashReset } from './${modulePath}'
      export { createTabsSplitRatioActions } from './src/renderer/src/store/slices/tabs/tabs-split-ratio-actions'
    `,
    resolveDir: root
  },
  write: false,
  platform: 'node',
  bundle: true,
  format: 'esm'
})
const { tabGroupSashReset, createTabsSplitRatioActions } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)
const win = new Window()
const leaf = (groupId) => ({ type: 'leaf', groupId })
const [a, b, c, d, e, f] = ['A', 'B', 'C', 'D', 'E', 'F'].map(leaf)
const split = (direction, ratio, first, second) => ({
  type: 'split',
  direction,
  ratio,
  first,
  second
})
const row = 'horizontal',
  col = 'vertical'
const line = (n, axis) =>
  [a, b, c, d, e, f].slice(0, n).reduceRight((y, x) => split(axis, 0.38, x, y))

// 격리 DOM에는 브라우저 배치 엔진이 없어 1픽셀 경계선을 포함한 실제 좌표를 직접 부여한다.
function draw(layout) {
  const handles = new Map(),
    panes = new Map()
  function place(node, x, y, width, height, path) {
    const box = win.document.createElement('div')
    box.getBoundingClientRect = () => new win.DOMRect(x, y, width, height)
    if (node.type === 'leaf') {
      panes.set(node.groupId, box.getBoundingClientRect())
      return box
    }
    const horizontal = node.direction === row
    const size = ((horizontal ? width : height) - 1) * node.ratio
    const dx = horizontal ? size + 1 : 0,
      dy = horizontal ? 0 : size + 1
    const child = (side) => (path ? path + '.' + side : side)
    box.dataset.tabGroupSplitPath = path
    const handle = win.document.createElement('div')
    handle.className = 'tab-group-split-resize-handle is-gutter'
    handle.getBoundingClientRect = () =>
      horizontal ? new win.DOMRect(x + size, y, 1, height) : new win.DOMRect(x, y + size, width, 1)
    handles.set(path, handle)
    box.append(
      place(
        node.first,
        x,
        y,
        horizontal ? size : width,
        horizontal ? height : size,
        child('first')
      ),
      handle,
      place(node.second, x + dx, y + dy, width - dx, height - dy, child('second'))
    )
    return box
  }
  const root = place(layout, 0, 0, 1006, 781, '')
  return { root, handles, panes }
}

function ratiosAt(layout, path, point) {
  const { root, handles } = draw(layout)
  const target = handles.get(path)
  const r = target.getBoundingClientRect()
  const [x, y] = point ?? [r.x + r.width / 2, r.y + r.height / 2]
  return tabGroupSashReset(root, target, x, y, layout)
}

function store(layout) {
  const other = leaf('other')
  let state = { layoutByWorktree: { current: layout, other } }
  let writes = 0
  const actions = createTabsSplitRatioActions((fn) => {
    const next = fn(state)
    if (next !== state) {
      state = { ...state, ...next }
      writes++
    }
  })
  return {
    resize(...args) {
      actions.setTabGroupSplitRatio('current', ...args)
      assert.equal(state.layoutByWorktree.other, other)
      return state.layoutByWorktree.current
    },
    writes: () => writes
  }
}

function apply(layout, path, point) {
  const ratios = ratiosAt(layout, path, point)
  const s = store(layout)
  const result = s.resize({ layout, ratios })
  assert.equal(s.writes(), 1)
  assert.deepEqual(ratiosAt(result, path), [])
  return result
}

const previous = globalThis.Element
globalThis.Element = win.Element
try {
  let runs = 0
  for (const axis of [row, col])
    for (let n = 2; n <= 6; n++) {
      const tree = line(n, axis)
      for (const path of draw(tree).handles.keys()) {
        const result = apply(tree, path)
        const { panes } = draw(result)
        assert.equal(panes.size, n)
        const field = axis === row ? 'width' : 'height'
        const expected = ((axis === row ? 1006 : 781) - (n - 1)) / n
        for (const pane of panes.values()) assert.ok(Math.abs(pane[field] - expected) < 0.001)
        runs++
      }
    }
  assert.equal(runs, 30)
  const mixed = split(row, 0.61, a, split(col, 0.28, b, c))
  const result = apply(mixed, 'second')
  assert.equal(result.ratio, 0.61)
  assert.equal(result.second.ratio, 0.5)
  const grid = split(row, 0.61, split(col, 0.28, a, b), split(col, 0.28, c, d))
  const linked = apply(grid, 'first')
  assert.equal(linked.ratio, 0.61)
  assert.equal(linked.first.ratio, 0.5)
  assert.equal(linked.second.ratio, 0.5)
  const cross = apply(grid, 'first', [613, 218])
  assert.equal(cross.ratio, 0.5)
  assert.equal(cross.first.ratio, 0.5)
  assert.equal(cross.second.ratio, 0.5)
  const uneven = split(row, 0.61, split(col, 0.28, a, b), split(col, 0.68, c, d))
  assert.equal(apply(uneven, 'first').second.ratio, 0.68)
  const stale = store(mixed)
  const batch = { layout: mixed, ratios: ratiosAt(mixed, 'second') }
  const manual = stale.resize('', 0.41)
  assert.equal(manual.ratio, 0.41)
  assert.equal(stale.resize(batch), manual)
  assert.equal(stale.resize('', 0.41), manual)
  assert.equal(stale.writes(), 1)
  const invalid = store(grid)
  const intents = ratiosAt(grid, 'first')
  assert.equal(intents.length, 2)
  intents[1].split.first = 'unexpected'
  assert.equal(invalid.resize({ layout: grid, ratios: intents }), grid)
  assert.equal(invalid.writes(), 0)
  console.log(
    '통과 · 가로·세로 경계선 30곳, 혼합 배치, 2×2 정렬과 교차점, 이전 배치와 잘못된 그룹 거부'
  )
} finally {
  if (previous === undefined) delete globalThis.Element
  else globalThis.Element = previous
  await win.happyDOM.abort()
  win.close()
}
