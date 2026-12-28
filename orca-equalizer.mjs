import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const usage = `Orca Tab Group Equalizer
사용법  node orca-equalizer.mjs <명령> <Orca 소스 루트>

  check   호환성과 적용 상태만 확인합니다.
  apply   탭 그룹 경계선 더블클릭 기능을 소스에 적용합니다.
  revert  적용 후 수정되지 않은 소스만 원래 상태로 복원합니다.

설치된 앱이나 Git 스테이징 영역은 변경하지 않습니다. 적용과 복원 후에는 소스에서 다시 실행하세요.`

const folder = 'src/renderer/src/components/tab-group'
const tabs = 'src/renderer/src/store/slices/tabs'
const existingFiles = [
  folder + '/TabGroupSplitNodeTree.tsx',
  tabs + '/tabs-slice-contract.ts',
  tabs + '/tabs-split-ratio-actions.ts'
]
const files = [
  ...existingFiles,
  folder + '/tab-group-sash-reset.ts',
  folder + '/tab-group-divider-reset.ts'
]
const patchPath = fileURLToPath(
  new URL('./patches/orca-tab-group-equalizer.patch', import.meta.url)
)

function requireState(condition, message) {
  if (!condition) throw new Error(message)
}

function git(cwd, args, input, env) {
  const options = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false']
  const result = spawnSync('git', [...options, ...args], {
    cwd,
    input,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000
  })
  if (result.error?.code === 'ENOENT') throw new Error('Git 실행 파일이 필요합니다.')
  requireState(
    result.status === 0,
    `Git ${args[0]} 실패. ${result.stderr?.trim() || 'Git과 소스 경로를 확인하세요.'}`
  )
  return result.stdout.trimEnd()
}

function regularFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false
  requireState(info.isFile() && info.nlink === 1, `일반 파일만 지원합니다. ${path}`)
  return true
}

function checkRoot(root) {
  requireState(
    !process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE,
    'Git 경로나 인덱스를 재지정하지 않은 셸에서 실행하세요.'
  )
  requireState(lstatSync(root).isDirectory(), 'Orca 소스 폴더의 실제 경로를 지정하세요.')
  const top = git(root, ['rev-parse', '--show-toplevel'])
  requireState(realpathSync(top) === realpathSync(root), 'Git 저장소의 최상위 폴더를 지정하세요.')
  const manifest = join(root, 'package.json')
  requireState(
    regularFile(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === 'orca',
    'Orca 소스 저장소가 아닙니다.'
  )
  for (const directory of [folder, tabs]) {
    let current = root
    for (const part of directory.split('/')) {
      current = join(current, part)
      requireState(
        lstatSync(current, { throwIfNoEntry: false })?.isDirectory(),
        '탭 그룹 경로가 없거나 링크입니다. 실제 소스 폴더를 사용하세요.'
      )
    }
  }
}

// Git이 읽는 경로와 패치에 명시된 원본·수정본 식별자를 모두 검사한다.
function inspectPatch(root, patch) {
  const stats = git(root, ['apply', '--numstat', '-z', '-'], patch).split('\0').filter(Boolean)
  const paths = stats.map((row) => row.match(/^\d+\t\d+\t(.+)$/)?.[1])
  const blocks = patch.split(/^diff --git /m)
  requireState(
    blocks.shift() === '' &&
      blocks.length === files.length &&
      paths.length === files.length &&
      files.every((file) => paths.includes(file)),
    `허용된 탭 그룹 파일 ${files.length}개만 변경할 수 있습니다.`
  )
  const ids = new Map()
  for (const block of blocks) {
    const [header, ...lines] = block.split('\n')
    const file = files.find((name) => header === `a/${name} b/${name}`)
    requireState(file && !ids.has(file), '잘못된 패치 대상입니다.')
    const existing = existingFiles.includes(file)
    if (!existing)
      requireState(lines.shift() === 'new file mode 100644', '새 모듈은 일반 파일이어야 합니다.')
    const index = lines.shift()?.match(/^index ([0-9a-f]{40})\.\.([0-9a-f]{40})( 100644)?$/)
    requireState(
      index &&
        Boolean(index[3]) === existing &&
        (index[1] === '0'.repeat(40)) !== existing &&
        lines.shift() === (existing ? '--- a/' + file : '--- /dev/null') &&
        lines.shift() === '+++ b/' + file &&
        lines[0]?.startsWith('@@ ') &&
        lines.every((line) => !line || /^[ +@\\-]/.test(line)),
      `지원하지 않는 패치 형식입니다. ${file}`
    )
    ids.set(file, { before: existing ? index[1] : null, after: index[2] })
  }
  return ids
}

function blobId(path) {
  if (!regularFile(path)) return null
  const bytes = readFileSync(path)
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

function status(root, ids) {
  const head = existingFiles
    .map((file) => `100644 blob ${ids.get(file).before}\t${file}`)
    .join('\n')
  const index = existingFiles.map((file) => `100644 ${ids.get(file).before} 0\t${file}`).join('\n')
  requireState(
    git(root, ['ls-tree', 'HEAD', '--', ...files]) === head,
    '이 소스 버전은 지원하지 않습니다. README에서 지원 판본을 확인하세요.'
  )
  requireState(
    git(root, ['ls-files', '--stage', '--', ...files]) === index,
    '대상 파일이 스테이징되었거나 충돌 중입니다. 현재 작업을 보존합니다.'
  )
  const current = files.map((file) => blobId(join(root, file)))
  for (const state of ['before', 'after']) {
    if (files.every((file, i) => current[i] === ids.get(file)[state])) return state
  }
  throw new Error(
    '대상 파일에 다른 변경이 있거나 일부만 적용됐습니다. 덮어쓰지 않습니다. git status와 git diff를 확인하세요.'
  )
}

// git apply --check는 문맥을 확인하지만 결과 바이트까지 대조하지는 않는다.
function preview(root, ids, args, patch, applied) {
  const temp = realpathSync(tmpdir())
  const scratch = mkdtempDisposableSync(join(temp, 'orca-equalizer-preview-'))
  try {
    for (const directory of [folder, tabs])
      mkdirSync(join(scratch.path, directory), { recursive: true })
    for (const file of applied ? files : existingFiles) {
      copyFileSync(join(root, file), join(scratch.path, file))
    }
    // 임시 경로가 다른 저장소 안에 있어도 복사한 파일을 기준으로 패치를 검사한다.
    // 새 저장소의 설정이나 객체가 외부 경로에 기록되지 않도록 한다.
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (/^GIT_(COMMON_DIR|OBJECT_DIRECTORY)$/i.test(key)) delete env[key]
    }
    git(scratch.path, ['init', '--quiet', '--template='], undefined, env)
    git(scratch.path, [...args, '-'], patch, env)
    const expected = applied ? 'before' : 'after'
    requireState(
      files.every((file) => blobId(join(scratch.path, file)) === ids.get(file)[expected]),
      '패치 본문과 예상 결과가 다릅니다. 배포본을 다시 확인하세요.'
    )
  } finally {
    requireState(
      dirname(realpathSync(scratch.path)) === temp,
      '임시 폴더 위치가 변경되어 정리를 중단했습니다.'
    )
    scratch.remove()
  }
}

function main([action, target, ...extra]) {
  if ((action === '--help' || action === '-h') && !target) return console.log(usage)
  requireState(['check', 'apply', 'revert'].includes(action) && target && !extra.length, usage)
  const root = resolve(target)
  checkRoot(root)
  requireState(regularFile(patchPath), '패치 파일을 찾을 수 없습니다.')
  const patch = readFileSync(patchPath, 'utf8').replaceAll('\r\n', '\n')
  const ids = inspectPatch(root, patch)
  const current = status(root, ids)
  const applied = current === 'after'
  const args = ['apply', '--whitespace=nowarn', ...files.map((file) => '--include=' + file)]
  if (applied) args.push('--reverse')
  git(root, [...args, '--check', '-'], patch)
  preview(root, ids, args, patch, applied)
  if (action === 'check') return console.log(applied ? '적용됨 · 복원 가능' : '원본 · 적용 가능')
  if (applied === (action === 'apply'))
    return console.log(applied ? '이미 적용됨' : '이미 원본 상태입니다.')
  requireState(status(root, ids) === current, '검사 중 대상이 변경되어 중단했습니다.')
  git(root, [...args, '-'], patch)
  requireState(
    status(root, ids) !== current,
    '적용 결과가 예상과 다릅니다. 소스 상태를 확인하세요.'
  )
  console.log(`${applied ? '복원' : '적용'} 완료 · 대상 경로 ${files.length}개를 확인했습니다.`)
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(`[실패] ${error.message}`)
  process.exitCode = 1
}
