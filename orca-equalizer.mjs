import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const usage = `Orca Tab Group Equalizer
사용법  node orca-equalizer.mjs <명령> <Orca 소스 루트>
        node orca-equalizer.mjs doctor [Orca 소스 루트]

  doctor  개발 도구와 지정한 소스의 재사용 여부를 확인합니다. 설치하지 않습니다.
  check   호환성과 적용 상태만 확인합니다.
  apply   소스를 검사하고 패치를 적용한 뒤 임시 사본에서 복원까지 확인합니다.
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
const releaseHead = 'd785a30f152398afcc3be6f59f7c3c41b3a38d4c'
const desktopInputs = ['package.json', 'pnpm-lock.yaml', 'config/.bun-version']
const mobileInputs = ['mobile/package.json', 'mobile/pnpm-lock.yaml']
const buildInputs = [...desktopInputs, ...mobileInputs]
const patchPath = fileURLToPath(
  new URL('./patches/orca-tab-group-equalizer.patch', import.meta.url)
)

function requireState(condition, message) {
  if (!condition) throw new Error(message)
}

function git(cwd, args, input, env) {
  const options = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false']
  const limit = process.env.ORCA_EQ_GIT_TIMEOUT_MS ?? '30000'
  requireState(
    /^[1-9]\d{0,5}$/.test(limit) && Number(limit) <= 600000,
    'ORCA_EQ_GIT_TIMEOUT_MS는 1~600000 사이의 정수(ms)로 지정하세요.'
  )
  const result = spawnSync('git', [...options, ...args], {
    cwd,
    input,
    env: { ...(env ?? process.env), GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(limit)
  })
  if (result.error?.code === 'ENOENT') throw new Error('Git 실행 파일이 필요합니다.')
  if (result.error?.code === 'ETIMEDOUT') {
    throw new Error(`Git ${args[0]} 시간 초과 (ETIMEDOUT, ${limit}ms). 재시도 전에 check로 상태를 확인하세요.`, {
      cause: result.error
    })
  }
  if (result.error) throw result.error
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
  const [top, head] = git(root, ['rev-parse', '--show-toplevel', 'HEAD']).split('\n')
  requireState(realpathSync(top) === realpathSync(root), 'Git 저장소의 최상위 폴더를 지정하세요.')
  const manifest = join(root, 'package.json')
  requireState(regularFile(manifest), 'Orca 소스의 package.json이 없습니다.')
  const text = readFileSync(manifest, 'utf8')
  let project
  try {
    project = JSON.parse(text)
  } catch {
    throw new Error('소스의 package.json 형식을 확인하세요. 파일을 변경하지 않았습니다.')
  }
  requireState(project?.name === 'orca', 'Orca 소스 저장소가 아닙니다.')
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
  return head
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
  return contentId(readFileSync(path))
}

function contentId(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

// doctor만 두 묶음을 함께 읽는다. 쓰기 전후의 검사는 매번 패치 경로를 새로 조회한다.
function sourceEntries(root, includeBuild = false) {
  const paths = includeBuild ? [...files, ...buildInputs] : files
  return {
    head: git(root, ['ls-tree', 'HEAD', '--', ...paths]).split('\n'),
    index: git(root, ['ls-files', '--stage', '--', ...paths]).split('\n')
  }
}

function status(root, ids, entries = sourceEntries(root)) {
  // 준비 파일의 정확한 경로만 제외한다. 예상 밖의 행은 비교에 남겨 중단한다.
  const patchRows = (rows) => rows
    .filter((row) => !buildInputs.includes(row.split('\t')[1]))
    .join('\n')
  const head = existingFiles
    .map((file) => `100644 blob ${ids.get(file).before}\t${file}`)
    .join('\n')
  const index = existingFiles.map((file) => `100644 ${ids.get(file).before} 0\t${file}`).join('\n')
  requireState(
    patchRows(entries.head) === head,
    '이 소스 버전은 지원하지 않습니다. README에서 지원 판본을 확인하세요.'
  )
  requireState(
    patchRows(entries.index) === index,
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

function validateChange(root, ids, patch, applied) {
  const args = ['apply', '--whitespace=nowarn', ...files.map((file) => '--include=' + file)]
  if (applied) args.push('--reverse')
  git(root, [...args, '--check', '-'], patch)
  preview(root, ids, args, patch, applied)
  return args
}

function showResult(root, message, applied) {
  if (message) console.log(message)
  console.log(`개발용 Orca 소스 · ${root}`)
  console.log('설치판과 실행 중인 창은 그대로입니다.')
  if (applied) {
    console.log('적용됨 · 복원 가능')
    console.log('개발 환경을 준비한 뒤 위 폴더에서 pnpm dev --worktree-profile 로 실행하세요.')
    console.log('개발용 창에서 탭 그룹 사이의 선을 더블클릭해 크기를 확인하세요.')
  }
}

// 도구 파일만 조회한다. Corepack이나 네이티브 모듈을 실행하지 않는다.
function checkDevTools() {
  const windows = process.platform === 'win32'
  const local = (dir) => dir && isAbsolute(dir) && (!windows || /^[a-z]:[\\/]/i.test(dir))
  const dirs = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ''))
    .filter((dir) => local(dir) && !(windows && /[\\/]WindowsApps[\\/]?$/i.test(dir)))

  function file(path) {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }

  function onPath(...names) {
    return dirs.some((dir) => names.some((name) => file(join(dir, name))))
  }

  function children(dir) {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(dir, entry.name))
    } catch {
      return []
    }
  }

  function windowsChecks(arch) {
    const standard = [
      ...new Set([process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(local))
    ]
    const compilers = [process.env.VCToolsInstallDir].filter(local)
    for (const dir of standard) {
      for (const year of children(join(dir, 'Microsoft Visual Studio'))) {
        for (const edition of children(year)) {
          compilers.push(...children(join(edition, 'VC', 'Tools', 'MSVC')))
        }
      }
    }
    const msvc = compilers.some((dir) =>
      ['Hostx64', 'Hostarm64', 'Hostx86'].some((host) => file(join(dir, 'bin', host, arch, 'cl.exe')))
    )
    const kits = [process.env.WindowsSdkDir, ...standard.map((dir) => join(dir, 'Windows Kits', '10'))]
    const sdk = kits.filter(local).some((dir) =>
      children(join(dir, 'Include')).some((include) =>
        file(join(include, 'um', 'Windows.h')) &&
        file(join(dir, 'Lib', basename(include), 'um', arch, 'kernel32.lib'))
      )
    )
    return [
      ['Visual Studio Build Tools · MSVC C++ (' + arch + ')', msvc],
      ['Windows SDK (' + arch + ')', sdk]
    ]
  }

  const [major, minor] = process.versions.node.split('.').map(Number)
  const checks = [
    ['Node.js 24.x 중 24.16 이상 (현재 ' + process.version + ')', major === 24 && minor >= 16],
    ['Git', onPath(windows ? 'git.exe' : 'git')],
    ['pnpm 12.18.0', windows ? onPath('pnpm.cmd', 'pnpm.exe') : onPath('pnpm')],
    ['Bun 1.5.0', onPath(windows ? 'bun.exe' : 'bun')],
    ['Python 3', windows ? onPath('python.exe', 'python3.exe') : onPath('python3')],
    ...(windows
      ? windowsChecks(process.arch === 'ia32' ? 'x86' : process.arch)
      : [['C++ 컴파일러', onPath('c++', 'clang++', 'g++')]])
  ]
  console.log('Orca v1.4.324 개발 환경 · Node.js 버전과 나머지 도구의 파일 위치를 확인합니다.')
  console.log('소스 패치에는 Git과 Node.js 24.4 이상이 필요합니다.')
  for (const [name, found] of checks) console.log(found ? '[확인]' : '[미확인]', name)
  console.log('Node.js 외의 버전과 네이티브 모듈의 호환성은 별도로 확인하세요.')
  console.log('개발판 준비 전 신뢰하는 도구로 pnpm --version 과 bun --version 을 실행해 확인하세요.')
  if (windows) {
    console.log('Windows에서는 Visual Studio의 ‘C++를 사용한 데스크톱 개발’과 Windows SDK를 확인하세요.')
  }
  console.log('https://github.com/stablyai/orca/blob/v1.4.324/docs/development.md')
  return checks.every(([, found]) => found)
}

function inspectSource(root, includeBuild = false) {
  console.error('[진행] 소스, 패치와 사용자 변경 확인')
  const revision = checkRoot(root)
  requireState(regularFile(patchPath), '패치 파일을 찾을 수 없습니다.')
  const patch = readFileSync(patchPath, 'utf8').replaceAll('\r\n', '\n')
  const ids = inspectPatch(root, patch)
  const entries = sourceEntries(root, includeBuild)
  const current = status(root, ids, entries)
  const applied = current === 'after'
  console.error(`[진행] 임시 사본에서 ${applied ? '복원' : '적용'} 시험`)
  const args = validateChange(root, ids, patch, applied)
  return { patch, ids, current, applied, args, entries, revision }
}

// pnpm 내부 연결은 허용하되 개발 소스 밖의 공유 저장소와 설치판을 읽지 않는다.
function localMetadata(root, name, statOnly = false) {
  let path = root
  for (const part of name.split('/')) {
    path = join(path, part)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return
    if (info.isSymbolicLink()) {
      path = realpathSync(path)
      const rel = relative(root, path)
      requireState(
        !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep),
        '외부 경로는 검사하지 않습니다. 확인 보류 · 기존 연결을 유지하고 설치 종료 코드, 필수 모듈 버전과 실행 결과를 확인하세요.'
      )
      requireState(
        name.includes('node_modules/') && rel.split(sep).includes('node_modules') &&
          basename(path) === part,
        '표준 의존성 연결 경로가 아닙니다. 링크 대상을 확인하세요.'
      )
    }
  }
  const info = statSync(path)
  requireState(
    info.isFile() && info.size > 0 && (statOnly || info.size <= 4 * 1024 * 1024),
    '설치 기록이 비어 있거나 지원 범위를 벗어났습니다.'
  )
  return statOnly ? info : readFileSync(path)
}

function desktopProblem(root, manifest) {
  const version = manifest.devDependencies?.electron
  if (!packageMatches(root, '', 'electron', version)) return 'Electron 패키지 누락 또는 버전 불일치'
  const dist = 'node_modules/electron/dist/'
  const binary = { win32: 'electron.exe', linux: 'electron', darwin: 'Electron.app/Contents/MacOS/Electron' }
  if (!binary[process.platform] || !localMetadata(root, dist + binary[process.platform], true)) {
    return 'Electron 실행 파일 미확인 · 본체 설치가 끝났는지 확인하세요.'
  }
  if (localMetadata(root, dist + 'version')?.toString().trim() !== version) {
    return 'Electron 실행 판본 누락 또는 불일치'
  }
  if (process.platform !== 'win32') return
  const name = '@vscode/windows-process-tree'
  if (!packageMatches(root, '', name, manifest.optionalDependencies?.[name])) {
    return name + ' 누락 또는 버전 불일치'
  }
  const addon = localMetadata(root, 'node_modules/' + name + '/build/Release/windows_process_tree.node')
  if (!addon) return 'Windows 네이티브 모듈 없음 · C++ 빌드 결과를 확인하세요.'
  const offset = addon.length >= 64 ? addon.readUInt32LE(60) : 0
  if (
    offset < 64 || offset + 6 > addon.length ||
    addon.readUInt16LE(0) !== 0x5a4d || addon.readUInt32LE(offset) !== 0x4550
  ) return 'Windows 모듈 형식 확인 필요'
  const machine = { x64: 0x8664, arm64: 0xaa64, ia32: 0x14c }[process.arch]
  if (addon.readUInt16LE(offset + 4) !== machine) return 'Windows 모듈과 Node.js의 CPU 종류가 다릅니다.'
  // 문자열 부재만 진단한다. 실제 내보내기와 플래그 값은 Orca의 로드 검사가 필요하다.
  const markers = ['supportedProcessDataFlags', 'getProcessCreationTime', 'getSnapshotProcessCreationTime']
  if (!markers.every((name) => addon.includes(name))) {
    return 'Orca 확장 표시가 없는 Windows 모듈입니다. 공식 빌드 절차를 확인하세요.'
  }
}

function packageMatches(root, dir, name, expected) {
  const bytes = localMetadata(root, dir + 'node_modules/' + name + '/package.json')
  if (!bytes || !expected) return false
  const manifest = JSON.parse(bytes.toString('utf8'))
  return manifest?.name === name && manifest.version === expected
}

function matchingLock(source, installed) {
  const normalize = (bytes) => bytes.toString('utf8').replaceAll('\r\n', '\n').trimEnd()
  const full = normalize(source)
  const snapshot = normalize(installed)
  if (!snapshot.startsWith('lockfileVersion:') && !snapshot.startsWith('---\nlockfileVersion:')) {
    return false
  }
  if (full === snapshot) return true
  // 기준 판본의 pnpm 잠금 파일은 두 문서이며 가상 저장소에는 두 번째만 남는다.
  const docs = full.split('\n---\n')
  return docs.length === 2 && docs[0].startsWith('---\nlockfileVersion:') &&
    docs[1].startsWith('lockfileVersion:') && docs[1] === snapshot
}

function checkBuildInputs(root, { head, index }, revision) {
  const firstInstall = '설치 기록 없음 · 첫 설치 대상'
  function inspect(dir, paths) {
    const source = new Map()
    for (const name of paths) {
      const bytes = localMetadata(root, name)
      if (!bytes) return '소스 준비 파일 누락 · ' + name
      source.set(name, bytes)
      // 패치 대상과 달리 이 5개 파일은 읽기만 한다. HEAD와 인덱스는 항상 같은 원본이어야 한다.
      const matches = (id) =>
        head.includes('100644 blob ' + id + '\t' + name) &&
        index.includes('100644 ' + id + ' 0\t' + name)
      if (!matches(contentId(bytes))) {
        // Latin-1로 바이트를 일대일로 보존한다. 혼합 줄끝 및 단독 CR은 변환하지 않는다.
        const text = bytes.toString('latin1')
        if (!text.includes('\r\n') || /(?<!\r)\n|\r(?!\n)/.test(text) ||
            !matches(contentId(Buffer.from(text.replaceAll('\r\n', '\n'), 'latin1')))) {
          return '소스 또는 스테이징 변경 · ' + name + ' 보존 후 확인하세요.'
        }
        console.log('줄바꿈만 다릅니다 · ' + name + ' · 파일을 그대로 두고 검사를 계속합니다.')
      }
    }
    const manifest = JSON.parse(source.get(dir + 'package.json').toString('utf8'))
    if (
      manifest?.name !== (dir ? 'orca-mobile' : 'orca') ||
      typeof manifest.packageManager !== 'string' ||
      manifest.packageManager.split('+')[0] !== 'pnpm@12.18.0' ||
      (!dir && source.get('config/.bun-version').toString().trim() !== '1.5.0')
    ) {
      return '기준 프로젝트 또는 빌드 도구 버전이 다릅니다.'
    }
    // 로컬 잠금 기록이 없어도 다른 설치 구조나 진행 중인 작업일 수 있다.
    if (!lstatSync(join(root, dir, 'node_modules'), { throwIfNoEntry: false })) return firstInstall
    const installed = localMetadata(root, dir + 'node_modules/.pnpm/lock.yaml')
    if (!installed) return '설치 기록 없음 · 기존 node_modules 확인 보류 · 설치 경로와 진행 상태를 확인하세요.'
    if (!matchingLock(source.get(dir + 'pnpm-lock.yaml'), installed)) {
      return '잠금 파일 불일치 · 해당 폴더의 의존성을 확인하세요.'
    }
    if (dir) {
      const name = 'react-native-libsodium'
      if (!packageMatches(root, dir, name, manifest.dependencies?.[name])) {
        return name + ' 누락 또는 버전 불일치'
      }
    } else return desktopProblem(root, manifest)
  }
  function report(label, dir, paths) {
    try {
      const problem = inspect(dir, paths)
      console.log(label + ' · ' + (problem ?? '재사용 후보'))
      if (problem === firstInstall) return 'new'
      return problem ? 'hold' : 'reuse'
    } catch (error) {
      const reason = error instanceof SyntaxError ? '패키지 정보 손상'
        : error.code ? '파일 확인 실패 (' + error.code + ')' : error.message
      console.log(label + ' · ' + reason)
      return 'hold'
    }
  }
  const desktop = report('본체', '', desktopInputs)
  const mobile = report('모바일', 'mobile/', mobileInputs)
  console.log('재사용 후보는 실제 빌드나 실행을 보장하지 않습니다. 설치와 빌드는 실행하지 않았습니다.')
  if (revision !== releaseHead) {
    console.log('기준 커밋과 다릅니다. 본체의 공식 v1.4.324 출처와 변경 내역을 확인할 때까지 설치와 실행은 보류하세요.')
    return false
  }
  if (desktop === 'hold' || mobile === 'hold') {
    console.log('미확인 항목을 먼저 살펴보세요. 본체와 모바일 준비 절차는 README에 있습니다.')
    return false
  }
  if (desktop === 'reuse' || mobile === 'reuse') {
    console.log('재사용 후보로 표시된 쪽만, 같은 환경에서 정상 실행했고 의존성이 그대로라면 설치를 반복하지 않아도 됩니다.')
  }
  if (desktop === 'reuse' && mobile === 'reuse') return true
  const here = root === resolve('../orca')
  const base = here ? '../orca' : '.'
  console.log('공식 소스와 사용자 변경, 도구 버전, 패치 적용 상태를 확인한 뒤 ' +
    (here ? '현재 패치 도구 폴더' : 'Orca 본체 폴더') + '에서 한 줄씩 실행하세요.')
  console.log('출력이 잠시 없어도 중복 실행하지 마세요. 오류로 끝나면 다음 단계로 넘어가지 마세요.')
  const install = ' install --frozen-lockfile --prefer-offline --reporter=append-only'
  if (desktop === 'new') console.log('pnpm -C ' + base + install)
  if (mobile === 'new') console.log('pnpm -C ' + base + '/mobile' + install)
  return false
}

function diagnoseSource(target) {
  const root = resolve(target)
  console.log(`개발용 Orca 소스 · ${root}`)
  const info = lstatSync(root, { throwIfNoEntry: false })
  if (!info || (info.isDirectory() && readdirSync(root).length === 0)) {
    console.log(`[처음 준비] ${info ? '빈 폴더' : '소스 없음'} · 개발 도구부터 확인하고 공식 소스를 받으세요.`)
    console.log('짧은 경로를 선택하고 새 사본에만 아래 복제 옵션을 쓰세요.')
    const clone = 'git clone -c core.autocrlf=false --depth 1 --branch v1.4.324 --progress'
    if (root === resolve('../orca')) console.log(clone + ' https://github.com/stablyai/orca.git ../orca')
    else console.log('README의 저장소 주소와 지정한 경로 앞에 쓸 명령 · ' + clone)
    console.log('소스 다운로드, 의존성 설치와 첫 빌드에는 수 분 이상 걸릴 수 있습니다.')
    return false
  }
  requireState(info.isDirectory(), '파일이나 링크가 아닌 실제 소스 폴더를 지정하세요.')
  requireState(
    lstatSync(join(root, '.git'), { throwIfNoEntry: false }),
    '기존 폴더에 Git 원본이 없습니다. 덮어쓰지 말고 별도 경로를 선택하세요.'
  )
  const { applied, entries, revision } = inspectSource(root, true)
  console.log('패치 대상 파일은 다시 받을 필요가 없습니다. 설치판은 그대로입니다.')
  console.log(applied
    ? '적용됨 · 복원 가능 · 다시 적용할 필요가 없습니다.'
    : '원본 · 적용 가능 · 이 소스에 apply를 한 번 실행하세요.')
  return checkBuildInputs(realpathSync(root), entries, revision)
}

function main([action, target, ...extra]) {
  if ((action === '--help' || action === '-h') && !target) return console.log(usage)
  if (action === 'doctor') {
    requireState(target !== '' && !extra.length, usage)
    const tools = checkDevTools()
    if (!tools) console.log('[준비] 개발 도구의 미확인 항목부터 확인하세요. 패치만 할 때는 Git과 Node.js로 충분합니다.')
    const source = target === undefined || diagnoseSource(target)
    if (!tools || !source) process.exitCode = 2
    return
  }
  requireState(['check', 'apply', 'revert'].includes(action) && target && !extra.length, usage)
  const root = resolve(target)
  const { patch, ids, current, applied, args } = inspectSource(root)
  if (action === 'check') return showResult(root, applied ? '' : '원본 · 적용 가능', applied)
  if (applied === (action === 'apply')) {
    return showResult(root, applied ? '이미 적용됨' : '이미 원본 상태입니다.', applied)
  }
  requireState(status(root, ids) === current, '검사 중 대상이 변경되어 중단했습니다.')
  console.error(`[진행] 소스 ${applied ? '복원' : '적용'} 및 결과 확인`)
  try {
    git(root, [...args, '-'], patch)
    requireState(status(root, ids) !== current, '적용 결과가 예상과 다릅니다.')
    if (!applied) {
      console.error('[진행] 적용 결과의 임시 사본에서 복원 시험')
      validateChange(root, ids, patch, true)
    }
  } catch (error) {
    console.error('[주의] 대상 파일이 바뀌었을 수 있습니다. 자동 재시도하지 않습니다. check로 확인하세요.')
    throw error
  }
  showResult(
    root,
    `${applied ? '복원' : '적용'} 완료 · 대상 경로 ${files.length}개를 확인했습니다.`,
    !applied
  )
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(`[실패] ${error.message}`)
  process.exitCode = error.cause?.code === 'ETIMEDOUT' ? 124 : 1
}
