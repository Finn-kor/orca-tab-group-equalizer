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

function fixture(t) {
  const temp = realpathSync(tmpdir())
  const base = mkdtempSync(join(temp, 'orca-equalizer-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(base)), temp)
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })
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
      { cwd: repo, windowsHide: true, encoding: 'utf8', timeout: 15000 }
    )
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
  function run(action, ok = true, target = repo) {
    const result = spawnSync(process.execPath, [cli, action, target], {
      cwd: base,
      env,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 20000
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, ok ? 0 : 1, result.stdout + result.stderr)
    return result.stdout + result.stderr
  }
  return { repo, base, bundle, patch, env, git, read, write, run }
}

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
  run('apply', false)
  assert.equal(read(tree), original + '// 사용자 수정\n')
  git('add', '--', tree)
  write(tree, original)
  run('apply', false)
  assert.equal(read(tree), original)
  git('restore', '--staged', '--', tree)
  write(sash, '기존 파일')
  run('apply', false)
  assert.equal(read(sash), '기존 파일')
  assert.equal(read(tree), original)
})

test('사용자가 적용 후 수정한 파일은 복원 명령이 삭제하지 않는다', (t) => {
  const { read, write, run } = fixture(t)
  run('apply')
  write(divider, read(divider) + '// 보존\n')
  run('revert', false)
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
