import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const directory = 'src/renderer/src/components/tab-group'
const tree = directory + '/TabGroupSplitNodeTree.tsx'
const sash = directory + '/tab-group-sash-reset.ts'
const divider = directory + '/tab-group-divider-reset.ts'
const tabs = 'src/renderer/src/store/slices/tabs'
const tracked = [tree, tabs + '/tabs-slice-contract.ts', tabs + '/tabs-split-ratio-actions.ts']
const original = 'export const value = 1\n'
const modified = 'export const value = 2\n'

const testLimit = process.env.ORCA_EQ_TEST_TIMEOUT_MS ?? '120000'
assert.ok(
  /^[1-9]\d{0,6}$/.test(testLimit) && Number(testLimit) <= 3600000,
  'ORCA_EQ_TEST_TIMEOUT_MS는 1~3600000 사이의 정수(ms)로 지정하세요.'
)

function tempFolder(t) {
  const temp = realpathSync(tmpdir())
  const base = mkdtempSync(join(temp, 'orca-equalizer-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(base)), temp)
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })
  return base
}

function fixture(t) {
  const base = tempFolder(t)
  const cli = join(base, 'orca-equalizer.mjs')
  const repo = join(base, 'Orca 예시')
  const bundle = join(base, 'patches', 'orca-tab-group-equalizer.patch')
  mkdirSync(dirname(bundle))
  mkdirSync(join(repo, directory), { recursive: true })
  mkdirSync(join(repo, tabs), { recursive: true })
  copyFileSync(new URL('../orca-equalizer.mjs', import.meta.url), cli)
  const read = (file) => readFileSync(join(repo, file), 'utf8')
  const write = (file, value) => writeFileSync(join(repo, file), value)
  function git(...args) {
    const result = spawnSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: repo, windowsHide: true, encoding: 'utf8', timeout: 30000 }
    )
    if (result.error?.code === 'ETIMEDOUT') {
      assert.fail(`시험 저장소 준비·검사 중 Git ${args[0]} 시간 초과 (ETIMEDOUT, 30000ms)`)
    }
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    return result.stdout
  }
  git('init', '-q')
  write('package.json', '{"name":"orca","homepage":"https://github.com/stablyai/orca"}\n')
  write('.gitattributes', '* text eol=lf\n')
  for (const path of tracked) write(path, original)
  git('add', '--', '.gitattributes', 'package.json', ...tracked)
  git('commit', '-qm', '합성 원본')
  for (const path of tracked) write(path, modified)
  write(sash, 'export const sash = 1\n')
  write(divider, 'export const divider = 1\n')
  git('add', '--', ...tracked, sash, divider)
  const patch = git('diff', '--cached', '--full-index', '--no-color', '--no-ext-diff')
  writeFileSync(bundle, patch)
  git('restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked, sash, divider)

  const env = { ...process.env }
  function diagnose(target = repo, cwd = base) {
    const result = spawnSync(process.execPath, [cli, 'doctor', target], {
      cwd, env, windowsHide: true, encoding: 'utf8', timeout: Number(testLimit)
    })
    assert.ifError(result.error)
    return { code: result.status, output: result.stdout + result.stderr }
  }
  function run(action, ok = true, target = repo) {
    const result = spawnSync(process.execPath, [cli, action, target], {
      cwd: base,
      env,
      windowsHide: true,
      encoding: 'utf8',
      timeout: Number(testLimit)
    })
    if (result.error?.code === 'ETIMEDOUT' || result.status === 124) {
      const stage = result.status === 124 ? 'Git' : `CLI 전체 ${testLimit}ms`
      assert.fail(`${action} 시간 초과 (ETIMEDOUT, ${stage}). 보호 결과 미확인.\n${result.stderr ?? ''}`)
    }
    assert.ifError(result.error)
    assert.equal(result.status, ok ? 0 : 1, result.stdout + result.stderr)
    return result.stdout + result.stderr
  }
  return { repo, base, bundle, patch, env, git, read, write, run, diagnose }
}

function doctor(base, overrides = {}) {
  const executable = join(base, 'orca-equalizer.mjs')
  copyFileSync(new URL('../orca-equalizer.mjs', import.meta.url), executable)
  const result = spawnSync(process.execPath, [executable, 'doctor'], {
    cwd: base,
    env: { PATH: base, SystemRoot: process.env.SystemRoot, ...overrides },
    windowsHide: true,
    encoding: 'utf8',
    timeout: Number(testLimit)
  })
  assert.ifError(result.error)
  return result
}

test('doctor는 다운로드나 소스 없이 누락된 개발 도구를 알린다', (t) => {
  const result = doctor(tempFolder(t))
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stdout, /미확인.*pnpm 12\.18\.0/)
  assert.match(result.stdout, /미확인.*Bun 1\.5\.0/)
  assert.match(result.stdout, /미확인.*Python 3/)
  if (process.platform === 'win32') {
    assert.match(result.stdout, /미확인.*MSVC/)
    assert.match(result.stdout, /미확인.*Windows SDK/)
  }
})

test('Windows 준비 점검은 CPU와 SDK 판본이 맞는 파일만 인정한다', {
  skip: process.platform !== 'win32'
}, (t) => {
  const base = tempFolder(t)
  const arch = process.arch === 'ia32' ? 'x86' : process.arch
  const other = arch === 'x64' ? 'arm64' : 'x64'
  const env = { VCToolsInstallDir: base, WindowsSdkDir: base }
  const stub = (...parts) => {
    const path = join(base, ...parts)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'test file only')
  }
  for (const file of ['python.exe', 'git.exe', 'pnpm.cmd', 'bun.exe']) stub(file)
  stub('bin', 'Hostx64', other, 'cl.exe')
  stub('Include', '10.0.1', 'um', 'Windows.h')
  stub('Lib', '10.0.2', 'um', arch, 'kernel32.lib')
  const mixed = doctor(base, env)
  assert.equal(mixed.status, 2)
  assert.match(mixed.stdout, /미확인.*MSVC/)
  assert.match(mixed.stdout, /미확인.*Windows SDK/)
  stub('bin', 'Hostx64', arch, 'cl.exe')
  stub('Lib', '10.0.1', 'um', arch, 'kernel32.lib')
  const ready = doctor(base, env)
  assert.match(ready.stdout, /\[확인\].*MSVC/)
  assert.match(ready.stdout, /\[확인\].*Windows SDK/)
  assert.match(ready.stdout, /버전과 네이티브 모듈의 호환성은 별도로 확인/)
  const [major, minor] = process.versions.node.split('.').map(Number)
  assert.equal(ready.status, major === 24 && minor >= 16 ? 0 : 2, ready.stderr)
})

test('첫 준비와 기존 소스를 구분하고 잘못된 폴더를 덮어쓰지 않는다', (t) => {
  const { base, repo, diagnose, run, git, read, write } = fixture(t)
  const missing = join(base, '아직 없는 폴더')
  const first = diagnose(missing)
  assert.equal(first.code, 2, first.output)
  assert.match(first.output, /처음 준비/)
  assert.match(first.output, /git clone -c core\.autocrlf=false --depth 1 --branch v1\.4\.324 --progress/)
  assert.doesNotMatch(first.output, /^git clone .*orca\.git$/m)
  const standard = diagnose('../orca', repo)
  assert.match(standard.output, /^git clone .*orca\.git \.\.\/orca$/m)
  assert.throws(() => readdirSync(join(base, 'orca')), { code: 'ENOENT' })
  assert.throws(() => readdirSync(missing), { code: 'ENOENT' })
  mkdirSync(missing)
  assert.match(diagnose(missing).output, /빈 폴더/)
  writeFileSync(join(missing, 'notes.txt'), 'keep')
  assert.equal(diagnose(missing).code, 1)
  assert.deepEqual(readdirSync(missing), ['notes.txt'])
  const before = diagnose()
  assert.equal(before.code, 2, before.output)
  assert.ok(before.output.includes(repo))
  assert.match(before.output, /원본 · 적용 가능/)
  assert.match(before.output, /다시 받을 필요가 없습니다/)
  assert.doesNotMatch(before.output, /git clone/)
  assert.equal(git('status', '--porcelain'), '')
  run('apply')
  const after = diagnose()
  assert.match(after.output, /적용됨 · 복원 가능/)
  assert.match(after.output, /다시 적용할 필요가 없습니다/)
  write(tree, '사용자 편집')
  const changed = diagnose()
  assert.equal(changed.code, 1)
  assert.match(changed.output, /덮어쓰지 않습니다/)
  assert.doesNotMatch(changed.output, /재사용 후보/)
  assert.equal(read(tree), '사용자 편집')
})

test('doctor는 패치와 설치 준비 파일의 Git 원본과 스테이징을 각각 한 번만 조회한다', (t) => {
  const { diagnose, base, env, write, git } = buildFixture(t)
  env.GIT_TRACE2_EVENT = join(base, 'git-events.jsonl')
  const first = diagnose()
  assert.equal(first.code, 2, first.output)
  assert.match(first.output, /원본 · 적용 가능/)
  assert.equal(first.output.match(/설치 기록 없음/g)?.length, 2)
  const calls = readFileSync(env.GIT_TRACE2_EVENT, 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'start')
  for (const command of ['ls-tree', 'ls-files']) {
    const reads = calls.filter(({ argv }) => argv.includes(command))
    assert.equal(reads.length, 1, command)
    const paths = reads[0].argv
    assert.deepEqual(paths.slice(paths.indexOf('--') + 1).sort(), [
      ...tracked, sash, divider, 'package.json', 'config/.bun-version',
      'pnpm-lock.yaml', 'mobile/package.json', 'mobile/pnpm-lock.yaml'
    ].sort())
  }
  write(tree, modified)
  git('add', '--', tree)
  write(tree, original)
  const staged = diagnose()
  assert.equal(staged.code, 1)
  assert.match(staged.output, /스테이징/)
  assert.doesNotMatch(staged.output, /설치 기록 없음|재사용 후보/)
})

function buildFixture(t) {
  const f = fixture(t)
  const put = (path, data) => {
    mkdirSync(dirname(join(f.repo, path)), { recursive: true })
    f.write(path, data)
  }
  const packageManager = 'pnpm@12.18.0'
  const lock = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n"
  const sourceLock = '---\n' + lock + 'settings: {}\n---\n' + lock
  put('package.json', JSON.stringify({
    name: 'orca', packageManager, devDependencies: { electron: '45.8.2' },
    optionalDependencies: { '@vscode/windows-process-tree': '0.8.0' }
  }))
  put('config/.bun-version', '1.5.0\n')
  put('mobile/package.json', JSON.stringify({
    name: 'orca-mobile', packageManager, dependencies: { 'react-native-libsodium': '1.7.0' }
  }))
  put('pnpm-lock.yaml', sourceLock)
  put('mobile/pnpm-lock.yaml', sourceLock)
  f.git('add', '--', 'config/.bun-version', 'package.json', 'pnpm-lock.yaml', 'mobile')
  f.git('commit', '-qm', '준비 상태 시험용 선언과 잠금 파일')
  // 합성 저장소가 쓰는 CLI 사본에서만 기준 커밋을 바꾼다.
  const fixtureCLI = join(f.base, 'orca-equalizer.mjs')
  const pinned = readFileSync(fixtureCLI, 'utf8').replace(
    "const releaseHead = 'd785a30f152398afcc3be6f59f7c3c41b3a38d4c'",
    "const releaseHead = '" + f.git('rev-parse', 'HEAD').trim() + "'"
  )
  writeFileSync(fixtureCLI, pinned)
  return { ...f, put, lock, sourceLock }
}

test('첫 설치 안내는 설치 폴더가 없는 쪽만 표시하고 불완전한 기록은 먼저 확인하게 한다', (t) => {
  const { diagnose, put, lock, repo } = buildFixture(t)
  const plan = (output) => output.split('\n').filter((line) => line.startsWith('pnpm -C '))
  const install = ' install --frozen-lockfile --prefer-offline --reporter=append-only'
  const desktop = 'pnpm -C .' + install
  const mobile = 'pnpm -C ./mobile' + install
  const cold = diagnose()
  assert.equal(cold.code, 2)
  assert.deepEqual(plan(cold.output), [desktop, mobile])
  assert.throws(() => readdirSync(join(repo, 'node_modules')), { code: 'ENOENT' })
  assert.throws(() => readdirSync(join(repo, 'mobile/node_modules')), { code: 'ENOENT' })
  put('mobile/node_modules/.pnpm/lock.yaml', lock)
  assert.deepEqual(plan(diagnose().output), [])
  put('mobile/node_modules/react-native-libsodium/package.json',
    '{"name":"react-native-libsodium","version":"1.7.0"}')
  const partial = diagnose()
  assert.match(partial.output, /모바일.*재사용 후보/)
  assert.deepEqual(plan(partial.output), [desktop])
  put('node_modules/.modules.yaml', '기존 설치')
  const unknown = diagnose()
  assert.match(unknown.output, /본체.*확인 보류/)
  assert.deepEqual(plan(unknown.output), [])
})

test('모바일 설치 기록은 본체와 따로 대조하며 잠금 변경과 부분 설치를 구분한다', (t) => {
  const { diagnose, put, lock, sourceLock, read, git } = buildFixture(t)
  const missing = diagnose()
  assert.match(missing.output, /본체.*설치 기록 없음/)
  assert.match(missing.output, /모바일.*설치 기록 없음/)
  put('mobile/node_modules/.pnpm/lock.yaml', lock)
  assert.match(diagnose().output, /모바일.*react-native-libsodium/)
  const mobile = 'mobile/node_modules/react-native-libsodium/package.json'
  put(mobile, '{"name":"react-native-libsodium","version":"1.7.0"}')
  const partial = diagnose()
  assert.match(partial.output, /모바일.*재사용 후보/)
  assert.match(partial.output, /본체.*설치 기록 없음/)
  assert.equal(partial.code, 2)
  // 첫 문서만 일치하면 설치 기록을 재사용하지 않는다.
  put('mobile/node_modules/.pnpm/lock.yaml', lock + 'settings: {}\n')
  assert.match(diagnose().output, /모바일.*잠금 파일 불일치/)
  put('mobile/node_modules/.pnpm/lock.yaml', lock + 'changed: true\n')
  assert.match(diagnose().output, /모바일.*잠금 파일 불일치/)
  put('mobile/node_modules/.pnpm/lock.yaml', lock)
  put('mobile/pnpm-lock.yaml', sourceLock.replace('importers:', 'changed:'))
  assert.match(diagnose().output, /모바일.*변경/)
  git('add', '--', 'mobile/pnpm-lock.yaml')
  put('mobile/pnpm-lock.yaml', sourceLock)
  assert.match(diagnose().output, /모바일.*변경/)
  assert.equal(read('mobile/pnpm-lock.yaml'), sourceLock)
  assert.match(git('diff', '--cached', '--name-only'), /mobile\/pnpm-lock.yaml/)
})

test('같은 패키지 버전이라도 Windows 모듈과 Electron 준비가 끝나지 않으면 구분한다', {
  skip: process.platform !== 'win32'
}, (t) => {
  const { repo, diagnose, put, lock, read } = buildFixture(t)
  put('node_modules/.pnpm/lock.yaml', lock)
  put('node_modules/electron/package.json', '{"name":"electron","version":"45.8.2"}')
  assert.match(diagnose().output, /본체.*Electron 실행 파일/)
  put('node_modules/electron/dist/electron.exe', 'test fixture')
  put('node_modules/electron/dist/version', '45.8.1')
  assert.match(diagnose().output, /본체.*Electron 실행 판본/)
  put('node_modules/electron/dist/version', '45.8.2')
  const dir = 'node_modules/@vscode/windows-process-tree/'
  put(dir + 'package.json', '{"name":"@vscode/windows-process-tree","version":"0.8.0"}')
  const addon = dir + 'build/Release/windows_process_tree.node'
  assert.match(diagnose().output, /본체.*네이티브 모듈 없음/)
  // 실행 파일이 아닌 헤더와 문자열 표본이다. 진단 중 로드하지 않는다.
  const image = Buffer.alloc(256)
  image.write('MZ')
  image.writeUInt32LE(64, 60)
  image.write('PE\0\0', 64)
  image.writeUInt16LE(process.arch === 'arm64' ? 0x8664 : 0xaa64, 68)
  put(addon, image)
  assert.match(diagnose().output, /본체.*CPU/)
  image.writeUInt16LE({ x64: 0x8664, arm64: 0xaa64, ia32: 0x14c }[process.arch], 68)
  put(addon, image)
  assert.match(diagnose().output, /본체.*Orca 확장/)
  image.write('getSnapshotProcessCreationTime\0supportedProcessDataFlags\0getProcessCreationTime\0', 80)
  put(addon, image)
  const ready = diagnose()
  assert.match(ready.output, /본체.*재사용 후보/)
  assert.match(ready.output, /모바일.*설치 기록 없음/)
  assert.match(ready.output, /^pnpm -C \.\/mobile install .*--prefer-offline/m)
  assert.doesNotMatch(ready.output, /^pnpm -C \. install/m)
  assert.match(ready.output, /실제 빌드나 실행을 보장하지 않습니다/)
  assert.equal(read('node_modules/electron/dist/version'), '45.8.2')
  put('mobile/node_modules/.pnpm/lock.yaml', lock)
  put('mobile/node_modules/.pnpm/demo/node_modules/react-native-libsodium/package.json',
    '{"name":"react-native-libsodium","version":"1.7.0"}')
  const mobile = join('mobile', 'node_modules')
  const link = join(repo, mobile, 'react-native-libsodium')
  symlinkSync(join(repo, mobile, '.pnpm/demo/node_modules/react-native-libsodium'), link, 'junction')
  const both = diagnose()
  assert.match(both.output, /설치를 반복하지 않아도 됩니다/)
  assert.doesNotMatch(both.output, /pnpm -C /)
})

test('외부 설치 경로와 손상된 기록은 별도로 알리고 다른 구성 요소도 계속 검사한다', (t) => {
  const { diagnose, base, repo, put, lock } = buildFixture(t)
  const external = join(base, '외부 저장소')
  mkdirSync(external)
  writeFileSync(join(external, 'lock.yaml'), lock)
  mkdirSync(join(repo, 'node_modules'))
  symlinkSync(external, join(repo, 'node_modules/.pnpm'), process.platform === 'win32' ? 'junction' : 'dir')
  put('mobile/node_modules/.pnpm/lock.yaml', lock)
  put('mobile/node_modules/react-native-libsodium/package.json', '{invalid-contents')
  const result = diagnose()
  assert.equal(result.code, 2)
  assert.match(result.output, /본체.*외부 경로/)
  assert.match(result.output, /모바일.*정보 손상/)
  assert.doesNotMatch(result.output, /invalid-contents/)
  assert.equal(readFileSync(join(external, 'lock.yaml'), 'utf8'), lock)
  assert.deepEqual(readdirSync(external), ['lock.yaml'])
})

test('개발 소스의 선언 파일이 손상돼도 내용은 노출하지 않고 진단 단계를 밝힌다', (t) => {
  const { diagnose, write, read } = fixture(t)
  write('package.json', 'broken-manifest-text')
  const invalid = diagnose()
  assert.equal(invalid.code, 1)
  assert.match(invalid.output, /package.json.*형식/)
  assert.doesNotMatch(invalid.output, /broken-manifest-text/)
  assert.equal(read('package.json'), 'broken-manifest-text')
})

test('한 번의 적용으로 복원 가능 여부와 실행할 개발용 소스를 안내한다', (t) => {
  const { repo, run, read } = fixture(t)
  const output = run('apply')
  assert.match(output, /적용 완료/)
  for (const message of [output, run('check'), run('apply')]) {
    assert.match(message, /적용됨 · 복원 가능/)
    assert.ok(message.includes(repo))
    assert.match(message, /설치판/)
    assert.match(message, /pnpm dev --worktree-profile/)
    assert.match(message, /더블클릭/)
  }
  assert.match(run('revert'), /복원 완료/)
  assert.equal(read(tree), original)
  const unpatched = run('check')
  assert.ok(unpatched.includes(repo))
  assert.match(unpatched, /설치판/)
  assert.doesNotMatch(unpatched, /pnpm dev/)
})

test('검사와 중복 실행은 파일을 바꾸지 않고 복원은 기존 작업을 보존한다', (t) => {
  const { read, write, git, run } = fixture(t)
  write('notes.md', '별도 변경\n')
  git('add', '--', 'notes.md')
  const status = () => git('status', '--porcelain', '--untracked-files=all')
  const before = status()
  assert.match(run('check'), /적용 가능/)
  assert.equal(status(), before)
  run('revert')
  run('apply')
  for (const path of tracked) assert.equal(read(path), modified)
  assert.match(run('check'), /적용됨/)
  const after = status()
  run('apply')
  assert.equal(status(), after)
  run('revert')
  for (const path of tracked) assert.equal(read(path), original)
  assert.equal(status(), before)
  assert.equal(read('notes.md'), '별도 변경\n')
})

test('임시 폴더가 다른 Git 저장소 안에 있어도 검사·적용·복원할 수 있다', (t) => {
  const { base, env, git, read, run } = fixture(t)
  const outer = join(base, '별도 저장소')
  const temp = join(outer, '임시 폴더')
  git('init', '-q', outer)
  mkdirSync(temp)
  Object.assign(env, { TMPDIR: temp, TEMP: temp, TMP: temp })
  delete env.GIT_CEILING_DIRECTORIES

  assert.match(run('check'), /원본 · 적용 가능/)
  assert.equal(git('status', '--porcelain'), '')
  assert.match(run('apply'), /적용 완료/)
  assert.match(run('check'), /적용됨 · 복원 가능/)
  for (const path of tracked) assert.equal(read(path), modified)
  assert.equal(read(sash), 'export const sash = 1\n')
  assert.equal(read(divider), 'export const divider = 1\n')
  assert.match(run('revert'), /복원 완료/)
  assert.match(run('check'), /원본 · 적용 가능/)
  for (const path of tracked) assert.equal(read(path), original)
  for (const path of [sash, divider]) assert.throws(() => read(path), { code: 'ENOENT' })
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('-C', outer, 'status', '--porcelain'), '')
  assert.deepEqual(readdirSync(temp), [])
})

test('적용 전 수정, 부분 적용, 스테이징된 대상은 보존한다', (t) => {
  const { read, write, run, git } = fixture(t)
  write(tree, original + '// 사용자 수정\n')
  assert.match(run('apply', false), /덮어쓰지 않습니다/)
  assert.equal(read(tree), original + '// 사용자 수정\n')
  git('add', '--', tree)
  write(tree, original)
  assert.match(run('apply', false), /스테이징/)
  assert.equal(read(tree), original)
  git('restore', '--staged', '--', tree)
  write(sash, '기존 파일')
  assert.match(run('apply', false), /일부만 적용/)
  assert.equal(read(sash), '기존 파일')
  assert.equal(read(tree), original)
})

test('잘못된 Git 제한 시간은 쓰기 전에 거부하며 올바른 값으로 다시 검사할 수 있다', (t) => {
  const { env, run, read } = fixture(t)
  for (const value of ['0', '30s', '600001']) {
    env.ORCA_EQ_GIT_TIMEOUT_MS = value
    assert.match(run('apply', false), /ORCA_EQ_GIT_TIMEOUT_MS/)
    assert.equal(read(tree), original)
  }
  env.ORCA_EQ_GIT_TIMEOUT_MS = '30000'
  assert.match(run('check'), /원본 · 적용 가능/)
})

test('사용자가 적용 후 수정한 파일은 복원 명령이 삭제하지 않는다', (t) => {
  const { read, write, run } = fixture(t)
  run('apply')
  write(divider, read(divider) + '// 보존\n')
  assert.match(run('revert', false), /덮어쓰지 않습니다/)
  assert.match(read(divider), /보존/)
  assert.equal(read(tree), modified)
})

test('하위 디렉터리, 다른 프로젝트, 대상 부모 폴더 링크를 거부한다', (t) => {
  const { base, repo, run, read, write } = fixture(t)
  run('apply', false, join(repo, 'src'))
  write('package.json', '{"name":"other"}')
  run('apply', false)
  write('package.json', '{"name":"orca","homepage":"https://github.com/stablyai/orca"}\n')
  const target = join(base, 'outside')
  mkdirSync(target)
  const leaf = join(repo, directory)
  const file = 'TabGroupSplitNodeTree.tsx'
  writeFileSync(join(target, file), original)
  assert.equal(read(tree), original)
  assert.equal(dirname(realpathSync(leaf)), realpathSync(dirname(leaf)))
  renameSync(leaf, join(base, 'saved'))
  symlinkSync(target, leaf, process.platform === 'win32' ? 'junction' : 'dir')
  run('apply', false)
  assert.equal(readFileSync(join(target, file), 'utf8'), original)
})

test('대상 밖을 바꾸는 패치는 한 파일도 쓰기 전에 거부한다', (t) => {
  const { bundle, patch, run, read } = fixture(t)
  writeFileSync(bundle, patch.replaceAll(sash, 'extra.ts'))
  run('apply', false)
  assert.equal(read(tree), original)
  assert.throws(() => read('extra.ts'), { code: 'ENOENT' })
})

test('본문이 손상돼 Git이 예측한 결과와 다른 패치는 적용 전에 거부한다', (t) => {
  const { bundle, patch, read, run } = fixture(t)
  writeFileSync(bundle, patch.replace('+export const sash = 1', '+export const sash = 7'))
  assert.match(run('apply', false), /패치 본문과 예상 결과가 다릅니다/)
  for (const path of tracked) assert.equal(read(path), original)
  assert.throws(() => read(sash), { code: 'ENOENT' })
})

test('준비 파일 5개는 CRLF 변환만 허용하고 혼합 줄끝과 사용자 편집을 보존한다', (t) => {
  const { diagnose, read, write, git } = buildFixture(t)
  const inputs = ['package.json', 'config/.bun-version', 'pnpm-lock.yaml', 'mobile/package.json', 'mobile/pnpm-lock.yaml']
  const lf = new Map()
  for (const name of inputs) {
    let source = read(name)
    if (!source.endsWith('\n')) {
      source += '\n'
      write(name, source)
    }
    lf.set(name, source)
  }
  git('add', '--', ...inputs)
  git('commit', '-qm', 'LF 원본')
  const index = git('ls-files', '--stage')
  const crlf = (name) => lf.get(name).replaceAll('\n', '\r\n')
  for (const name of inputs) {
    write(name, crlf(name))
    const one = diagnose()
    assert.equal(one.code, 2)
    assert.match(one.output, /줄바꿈/)
    assert.doesNotMatch(one.output, /스테이징 변경/)
    assert.equal(read(name), crlf(name))
    write(name, lf.get(name))
  }
  for (const name of inputs) write(name, crlf(name))
  const all = diagnose()
  assert.equal(all.code, 2)
  assert.equal(all.output.match(/설치 기록 없음/g)?.length, 2)
  assert.equal(all.output.match(/줄바꿈/g)?.length, 5)
  assert.equal(git('ls-files', '--stage'), index)
  write(tree, original.replace('\n', '\r\n'))
  const patchFile = diagnose()
  assert.equal(patchFile.code, 1)
  assert.match(patchFile.output, /덮어쓰지 않습니다/)
  assert.equal(read(tree), original.replace('\n', '\r\n'))
  write(tree, original)
  const lock = 'pnpm-lock.yaml'
  for (const bad of [
    crlf(lock).replace('\r\n', '\n'), crlf(lock).replace('\r\n', '\r'),
    '\ufeff' + crlf(lock), ' ' + crlf(lock), crlf(lock).trimEnd(), crlf(lock) + 'extra: 1\r\n'
  ]) {
    write(lock, bad)
    assert.match(diagnose().output, /본체.*스테이징 변경/)
    assert.equal(read(lock), bad)
  }
  git('add', '--', lock)
  write(lock, crlf(lock))
  assert.match(diagnose().output, /본체.*스테이징 변경/)
})

test('외부 공유 저장소는 확인 보류로 분리하고 확인할 수 있는 쪽은 계속 검사한다', (t) => {
  for (const group of [[''], ['mobile/'], ['', 'mobile/']]) {
    const { diagnose, base, repo, lock } = buildFixture(t)
    const external = join(base, '공유 저장소')
    mkdirSync(external)
    writeFileSync(join(external, 'lock.yaml'), lock)
    for (const dir of group) {
      mkdirSync(join(repo, dir, 'node_modules'))
      symlinkSync(external, join(repo, dir, 'node_modules/.pnpm'), process.platform === 'win32' ? 'junction' : 'dir')
    }
    const result = diagnose()
    assert.equal(result.code, 2)
    assert.equal(result.output.match(/외부 경로.*확인 보류/g)?.length, group.length)
    assert.equal(result.output.match(/설치 기록 없음/g)?.length ?? 0, 2 - group.length)
    assert.doesNotMatch(result.output, /재사용 후보로 판정/)
    assert.doesNotMatch(result.output, /pnpm -C /)
    assert.equal(readFileSync(join(external, 'lock.yaml'), 'utf8'), lock)
    assert.deepEqual(readdirSync(external), ['lock.yaml'])
  }
})

test('준비 파일을 커밋한 다른 판본은 설치 명령을 안내하지 않는다', (t) => {
  const { git, diagnose, put } = buildFixture(t)
  assert.match(diagnose().output, /^pnpm -C /m)
  put('config/.bun-version', '1.5.0')
  git('add', '--', 'config/.bun-version')
  git('commit', '-qm', '별도 작업의 커밋')
  const after = diagnose()
  assert.equal(after.code, 2)
  assert.match(after.output, /기준 커밋과 다릅니다/)
  assert.doesNotMatch(after.output, /^pnpm -C /m)
  assert.equal(git('status', '--porcelain'), '')
})
