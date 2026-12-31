import test from 'node:test'
import assert from 'node:assert/strict'
import { remoteLayout } from '../../dist/src/layout.js'
import {
  buildSessionTitlesScript,
  isValidSessionId,
  normalizeSessionTitleIds,
  parseSessionTitlesOutput,
  readSessionTitles,
  SessionTitleCache,
  SESSION_TITLES_BATCH_SIZE,
} from '../../dist/src/session-titles.js'
import { createHost, makeFacts, makeTestService } from '../helpers/fake-remote.ts'
import { FakeSshPort } from '../helpers/fake-ssh-port.ts'

const layout = remoteLayout('/home/ubuntu')
const idsOfScript = (command) => {
  const match = /SESSION_TITLE_IDS='([^']*)'/.exec(command)
  return match ? JSON.parse(match[1]) : []
}

test('session id validation accepts safe names and rejects traversal or shell fragments', () => {
  assert.equal(isValidSessionId('session-fa66c5a3-86b4-4873-9eff-b260a7e38345'), true)
  assert.equal(isValidSessionId('mnemon-task-v1-d20e1386'), true)
  for (const bad of [
    '',
    ' ',
    '.hidden',
    '../session-x',
    'session/../x',
    'session x',
    "session';touch /tmp/pwn'",
    'session-a\nb',
    'a'.repeat(201),
    null,
    42,
  ]) {
    assert.equal(isValidSessionId(bad), false, JSON.stringify(bad))
  }
})

test('normalizeSessionTitleIds trims, deduplicates, filters and caps a batch at 200', () => {
  assert.ok(SESSION_TITLES_BATCH_SIZE <= 200)
  const many = Array.from({ length: 205 }, (_, index) => `session-${index}`)
  const normalized = normalizeSessionTitleIds([' session-a ', 'session-a', '../bad', 'session-b', ...many])
  assert.equal(normalized.length, 200)
  assert.deepEqual(normalized.slice(0, 2), ['session-a', 'session-b'])
  assert.deepEqual(normalizeSessionTitleIds('session-a'), [])
})

test('generated read script quotes the remote home and embeds only validated ids', () => {
  const custom = { ...layout, dshHome: "/home/o'neil/.dsh" }
  const script = buildSessionTitlesScript(custom, [
    'session-a',
    "session-b'; touch /tmp/pwn; '",
    '../etc/passwd',
    'session-a',
  ])
  assert.ok(script.includes("DSH_HOME='/home/o'\\''neil/.dsh'"), 'single quote in home is shell-escaped')
  assert.ok(script.includes('SESSION_TITLE_IDS=\'["session-a"]\''), 'invalid ids never reach the script')
  assert.equal(script.includes('touch /tmp/pwn'), false)
  assert.equal(script.includes('../etc/passwd'), false)
  assert.match(script, /storages\", \"session_projcache\", \"sessions\"/)
  assert.equal(script.includes('open('), true, 'the script is the read-only Python reader')
})

test('parseSessionTitlesOutput keeps only requested valid ids with non-blank string titles', () => {
  const raw = JSON.stringify({
    'session-a': '鲸豚氟耐受六主图绘制',
    'session-b': '  trimmed title  ',
    'session-blank': '   ',
    'session-number': 7,
    'session-object': { title: 'nope' },
    '../session-evil': 'ignored',
    'session-unasked': 'not part of this batch',
  })
  assert.deepEqual(
    parseSessionTitlesOutput(raw, ['session-a', 'session-b', 'session-blank', 'session-number', 'session-object']),
    {
      'session-a': '鲸豚氟耐受六主图绘制',
      'session-b': 'trimmed title',
    },
  )
  assert.deepEqual(parseSessionTitlesOutput('not json', ['session-a']), {})
  assert.deepEqual(parseSessionTitlesOutput('[]', ['session-a']), {})
  assert.deepEqual(parseSessionTitlesOutput('null', ['session-a']), {})
})

test('readSessionTitles splits batches and ignores failed or missing reads without caching them', async () => {
  const commands = []
  let fail = false
  const ssh = {
    async exec(command, options) {
      commands.push({ command, options })
      if (fail) throw new Error('transport down')
      const ids = idsOfScript(command)
      return {
        code: 0,
        stdout: JSON.stringify(
          Object.fromEntries(ids.filter((id) => id === 'session-0').map((id) => [id, 'first title'])),
        ),
        stderr: '',
      }
    },
  }
  const ids = Array.from({ length: 205 }, (_, index) => `session-${index}`)
  const first = await readSessionTitles(ssh, layout, ids)
  assert.deepEqual(first, { 'session-0': 'first title' })
  assert.equal(commands.length, 2)
  assert.deepEqual(idsOfScript(commands[0].command), ids.slice(0, 200))
  assert.deepEqual(idsOfScript(commands[1].command), ids.slice(200))
  assert.equal(commands[0].options.timeoutMs > 0, true)
  assert.equal(commands[0].options.maxBytes > 0, true)

  const retryCommands = []
  const retrySsh = {
    async exec(command) {
      retryCommands.push(command)
      if (fail) throw new Error('transport down')
      return { code: 1, stdout: '{"session-a":"ignored on nonzero"}', stderr: 'boom' }
    },
  }
  fail = true
  assert.deepEqual(await readSessionTitles(retrySsh, layout, ['session-a']), {})
  fail = false
  assert.deepEqual(await readSessionTitles(retrySsh, layout, ['session-a']), {})
  assert.equal(retryCommands.length, 2, 'a failed read is not remembered as an empty answer')
})

test('session title cache remembers found and missing answers for a short window', async () => {
  let clock = 1_000
  const cache = new SessionTitleCache(1_000, () => clock)
  const requested = []
  const answers = new Map([
    ['session-a', 'Recovered title'],
    ['session-b', ''],
  ])
  const ssh = {
    async exec(command) {
      const ids = idsOfScript(command)
      requested.push(ids)
      const out = {}
      for (const id of ids) {
        if (answers.get(id)) out[id] = answers.get(id)
      }
      return { code: 0, stdout: JSON.stringify(out), stderr: '' }
    },
  }
  assert.deepEqual(await readSessionTitles(ssh, layout, ['session-a', 'session-b'], { cache }), {
    'session-a': 'Recovered title',
  })
  assert.deepEqual(requested, [['session-a', 'session-b']])
  assert.deepEqual(await readSessionTitles(ssh, layout, ['session-a', 'session-b'], { cache }), {
    'session-a': 'Recovered title',
  })
  assert.equal(requested.length, 1, 'cached title and cached miss avoid re-reading the large files')
  clock += 1_001
  assert.deepEqual(await readSessionTitles(ssh, layout, ['session-a', 'session-b'], { cache }), {
    'session-a': 'Recovered title',
  })
  assert.equal(requested.length, 2, 'the cache expires')
})

test('service session titles are empty while disconnected and read through the connected runtime once', async () => {
  const { service } = await makeTestService()
  try {
    const host = await createHost(service)
    assert.deepEqual(await service.getSessionTitles(host.id, ['session-a']), {})

    const commands = []
    const ssh = new FakeSshPort({
      exec: async (command) => {
        commands.push(command)
        const ids = idsOfScript(command)
        return { code: 0, stdout: JSON.stringify({ 'session-a': '海洋哺乳动物表型库升级' }), stderr: '' }
      },
    })
    ssh.connected = true
    const runtime = service.runtimes.get(host.id)
    runtime.status = 'connected'
    runtime.ssh = ssh
    runtime.facts = makeFacts({ home: '/home/ubuntu' })

    assert.deepEqual(await service.getSessionTitles(host.id, ['session-a', '../bad']), {
      'session-a': '海洋哺乳动物表型库升级',
    })
    assert.equal(commands.length, 1)
    assert.ok(commands[0].includes("DSH_HOME='/home/ubuntu/.dsh'"))
    assert.deepEqual(idsOfScript(commands[0]), ['session-a'])
    assert.deepEqual(await service.getSessionTitles(host.id, ['session-a']), {
      'session-a': '海洋哺乳动物表型库升级',
    })
    assert.equal(commands.length, 1, 'repeated polls hit the per-host short cache')
  } finally {
    await service.shutdown()
  }
})
