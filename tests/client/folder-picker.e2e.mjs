import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const plugin = resolve(import.meta.dirname, '../..')
const harness = resolve(plugin, '../deepseek-harness')
const { chromium } = createRequire(join(harness, 'apps/web/package.json'))('playwright')

async function launchWeb(home, cleanup) {
  const profile = join(home, '.dsh/profiles/web')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await symlink(plugin, join(profile, 'node_modules/oh-my-knowledge'), 'junction')
  await writeFile(join(profile, 'cordis.patch.yml'), `
- id: ui-settings-general
  config:
    welcomeNoticeVersion: '2026-09-28.1'
- id: ui-settings-models
  config:
    credentialOnboarding: false
- insert:
    - id: oh-my-knowledge
      name: oh-my-knowledge
`)
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: join(home, '.dsh'),
    DSH_AGENTS_HOME: join(home, '.agents'), DSH_TELEMETRY_DISABLED: '1',
  }
  delete env.DEEPSEEK_API_KEY
  delete env.DEEPSEEK_BASE_URL
  const child = spawn(process.execPath, [
    join(harness, 'apps/cli/lib/bin.js'), 'web',
    '--patch', join(harness, 'apps/web/tests/pin-browse-picker.overlay.yml'),
    '--no-open', '--host', '127.0.0.1', '--port', '0',
  ], { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = new Promise(resolve => child.once('close', resolve))
  cleanup.push(async () => {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000)
    child.kill()
    try { await closed } finally { clearTimeout(timeout) }
  })
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('DSH Web startup timeout')), 90_000)
    child.once('error', reject)
    child.once('close', code => {
      clearTimeout(timeout)
      reject(new Error(`DSH Web stopped during startup (${code})`))
    })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', function onData(chunk) {
      output += chunk
      const url = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S+)\s/.exec(output)?.[1]
      if (url) {
        clearTimeout(timeout)
        child.stdout.off('data', onData)
        resolve(url)
      }
    })
  })
}

test('Web folder picker preserves the chosen directory across retry, cancellation and mount', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'omk-picker-')))
  const cleanup = [() => rm(home, { recursive: true, force: true, maxRetries: 3 })]
  t.after(async () => {
    const errors = []
    for (const dispose of cleanup.reverse()) {
      try { await dispose() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors)
  })
  const disappearing = join(home, 'disappearing')
  await mkdir(disappearing)
  await mkdir(join(home, 'notes'))
  // Windows strips trailing spaces from ordinary directory names.
  const target = process.platform === 'win32' ? 'my notes' : 'notes '
  await mkdir(join(home, target))
  const url = await launchWeb(home, cleanup)
  const browser = await chromium.launch()
  cleanup.push(() => browser.close())

  for (const locale of ['zh-CN', 'en-US']) {
    const zh = locale === 'zh-CN'
    const page = await browser.newPage({ locale, colorScheme: zh ? 'light' : 'dark' })
    const button = name => page.getByRole('button', { name, exact: true })
    const browse = button(zh ? '选择文件夹…' : 'Browse...')
    const confirm = button(zh ? '选择当前文件夹' : 'Select this folder')
    const picker = page.getByRole('dialog', { name: zh ? '选择 DSH 所在机器上的文件夹' : 'Choose a folder on the DSH host' })
    const focused = picker.locator('button:focus')
    const up = button(zh ? '返回上级' : 'Up one level')
    const retry = button(zh ? '重试' : 'Retry')
    const input = page.getByLabel(zh ? '本地目录路径' : 'Local folder path')
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await button(zh ? '知识库' : 'Knowledge base').click()
    await button(zh ? '挂载本地目录' : 'Mount local folder').click()
    await input.fill(join(home, 'notes'))
    await browse.click()
    await button('disappearing').waitFor()
    await focused.waitFor()
    await rename(disappearing, disappearing + '-away')
    await button('disappearing').press('Enter')
    const alert = picker.getByRole('alert')
    await alert.waitFor()
    assert.match(await alert.innerText(), zh ? /无法打开此文件夹/ : /Cannot open this folder/)
    assert.doesNotMatch(await alert.innerText(), /ENOENT|directory-picker/)
    assert.ok(await confirm.isDisabled())
    await rename(disappearing + '-away', disappearing)
    await retry.and(focused).waitFor()
    await page.keyboard.press('Enter')
    await picker.getByText(disappearing, { exact: true }).waitFor()
    await up.and(focused).waitFor()
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
    assert.ok(await browse.evaluate(el => el === document.activeElement))
    assert.equal(await input.inputValue(), join(home, 'notes'))

    await browse.click()
    await page.setViewportSize({ width: 370, height: 620 })
    await button('disappearing').waitFor()
    await button(target.endsWith(' ') ? '"notes "' : target).press('Enter')
    await picker.getByText(zh ? '没有子文件夹' : 'No subfolders').waitFor()
    await up.and(focused).waitFor()
    await confirm.click()
    assert.equal(await input.inputValue(), join(home, target))
    assert.ok(await browse.evaluate(el => el === document.activeElement))
    if (zh) {
      const [mounted] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith('/api/oh-my-knowledge/rpc')
          && r.request().postDataJSON()?.method === 'kb.mount'),
        button('确认').click(),
      ])
      const result = await mounted.json()
      assert.equal(result.ok, true)
      assert.equal(result.value.rootPath, join(home, target))
    }
    await page.close()
  }
})
