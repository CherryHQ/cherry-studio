import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { SystemSpeechNativeClient } from '../src/SystemSpeechNativeClient'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
const request = { operation: 'transcribe_stream', locale: 'zh-CN', sampleRate: 16000 } as const
const ready = { type: 'ready' }
const result = { ok: true, value: { operation: 'transcribe_stream', result: { locale: 'zh_CN', text: '你好世界' } } }
function revision(index: number, text: string, provisionalStart = 0, final = false) {
  return { type: 'revision', revision: index, text, provisionalStart, final }
}
function lines(...frames: unknown[]) {
  return frames.map((frame) => JSON.stringify(frame) + '\n').join('')
}
async function helper(source: string, timeoutMs = 2000) {
  const directory = await mkdtemp(join(tmpdir(), 'transcription-stream-'))
  directories.push(directory)
  const helperPath = join(directory, 'helper')
  await writeFile(join(directory, 'scenario.cjs'), `process.stdin.resume();\n${source}\n`)
  // Keep the executable immutable: Linux can reject a newly written executable with ETXTBSY.
  await symlink(fileURLToPath(new URL('./fixtures/runScenario.cjs', import.meta.url)), helperPath)
  return { directory, client: new SystemSpeechNativeClient({ helperPath, timeoutMs, killGraceMs: 250 }) }
}
/** A helper that answers each stdin line the way the native recogniser does. */
const recogniser = `
  const fs=require('node:fs'), path=require('node:path');
  const input=require('node:readline').createInterface({input:process.stdin});
  const say=(frame)=>process.stdout.write(JSON.stringify(frame)+'\\n');
  let chunks=0;
  input.on('line',(line)=>{
    fs.appendFileSync(path.join(__dirname,'received'),line+'\\n');
    const message=JSON.parse(line);
    if(message.operation) say(${JSON.stringify(ready)});
    else if(message.type==='pcm'){chunks+=1;say({type:'revision',revision:chunks,text:'你好世界'.slice(0,chunks*2),provisionalStart:(chunks-1)*2,final:false});}
    else { say({type:'revision',revision:chunks+1,text:'你好世界',provisionalStart:4,final:true}); say(${JSON.stringify(result)}); }
  });
`

// oxlint-disable-next-line native-platform/explicit-tags -- These tests launch POSIX executable fixtures.
describe.skipIf(process.platform === 'win32')('system speech transcription stream contract', () => {
  it('sends audio as it arrives and reports each revision before the input ends', async () => {
    const { directory, client } = await helper(recogniser)
    const stream = await client.transcribeStream(request)
    await stream.ready
    const revisions = stream.revisions[Symbol.asyncIterator]()

    await stream.write({ startFrame: 0, samples: new Float32Array([0.25, -0.5]) })
    expect(await revisions.next()).toEqual({
      done: false,
      value: { revision: 1, text: '你好', provisionalStart: 0, final: false }
    })
    await stream.write({ startFrame: 2, samples: new Float32Array([0.75]) })
    expect(await revisions.next()).toEqual({
      done: false,
      value: { revision: 2, text: '你好世界', provisionalStart: 2, final: false }
    })
    await stream.finish()

    expect(await revisions.next()).toEqual({
      done: false,
      value: { revision: 3, text: '你好世界', provisionalStart: 4, final: true }
    })
    await expect(stream.completed).resolves.toEqual({ locale: 'zh_CN', text: '你好世界' })
    expect(await revisions.next()).toEqual({ done: true, value: undefined })
    await stream.closed
    const received = (await readFile(join(directory, 'received'), 'utf8')).trim().split('\n')
    expect(received.map((line) => JSON.parse(line))).toEqual([
      request,
      { type: 'pcm', startFrame: 0, data: Buffer.from(new Float32Array([0.25, -0.5]).buffer).toString('base64') },
      { type: 'pcm', startFrame: 2, data: Buffer.from(new Float32Array([0.75]).buffer).toString('base64') },
      { type: 'end', frames: 3 }
    ])
  })

  it('keeps only the newest revision for a consumer that falls behind', async () => {
    const { client } = await helper(`
      process.stdout.write(${JSON.stringify(lines(ready, revision(1, '你'), revision(2, '你好'), revision(3, '你好世', 2)))});
      process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(lines(revision(4, '你好世界', 4, true), result))}));
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    await new Promise((resolve) => setTimeout(resolve, 100))
    await stream.finish()
    await expect(stream.completed).resolves.toMatchObject({ text: '你好世界' })
    const seen: number[] = []
    for await (const update of stream.revisions) seen.push(update.revision)
    expect(seen).toEqual([4])
  })

  it('delivers an empty revision when the recogniser revokes what it reported', async () => {
    const { client } = await helper(`
      process.stdout.write(${JSON.stringify(lines(ready, revision(1, '嗯')))});
      process.stdin.once('data',()=>setTimeout(()=>process.stdout.write(${JSON.stringify(lines(revision(2, '')))}),100));
      process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(lines(revision(3, '你好世界', 4, true), result))}));
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    const revisions = stream.revisions[Symbol.asyncIterator]()
    expect(await revisions.next()).toMatchObject({ value: { revision: 1, text: '嗯' } })
    expect(await revisions.next()).toEqual({
      done: false,
      value: { revision: 2, text: '', provisionalStart: 0, final: false }
    })
    await stream.finish()
    await expect(stream.completed).resolves.toMatchObject({ text: '你好世界' })
  })

  it.each([
    lines(revision(1, '你')),
    lines(ready, ready),
    lines(ready, revision(2, '你好'), revision(2, '你好世')),
    lines(ready, revision(1, '你好', 3)),
    lines(ready, revision(1, '', 1)),
    lines(ready, { ...revision(1, '你'), extra: true }),
    lines(ready, result),
    lines(ready) + 'x'.repeat(262_145)
  ])('rejects malformed, out-of-order or oversized output while the helper is still running', async (data) => {
    const { client } = await helper(`process.stdout.write(${JSON.stringify(data)});setInterval(()=>{},1000)`)
    const stream = await client.transcribeStream(request)
    await expect(stream.completed).rejects.toMatchObject({ code: 'native_helper_failed' })
    // A revision accepted before the fault may still be delivered; the failure must follow it.
    const updates = stream.revisions[Symbol.asyncIterator]()
    await expect(
      (async () => {
        while (!(await updates.next()).done);
      })()
    ).rejects.toMatchObject({ code: 'native_helper_failed' })
    await stream.closed
  })

  it.each([lines(result, revision(1, '你')), lines(result, result), '{"ok":true', ''])(
    'rejects output that does not end with exactly one result',
    async (tail) => {
      const { client } = await helper(`
        process.stdout.write(${JSON.stringify(lines(ready))});
        process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(tail)},()=>process.exit(0)));
      `)
      const stream = await client.transcribeStream(request)
      await stream.ready
      await stream.finish()
      await expect(stream.completed).rejects.toMatchObject({ code: 'native_helper_failed' })
    }
  )

  it('rejects audio that is out of order, oversized, not finite or sent before the helper is ready', async () => {
    const { client } = await helper(`setTimeout(()=>process.stdout.write(${JSON.stringify(lines(ready))}),100);`)
    const stream = await client.transcribeStream(request)
    await expect(stream.write({ startFrame: 0, samples: new Float32Array([0.1]) })).rejects.toMatchObject({
      code: 'invalid_request'
    })
    await stream.ready
    for (const chunk of [
      { startFrame: 1, samples: new Float32Array([0.1]) },
      { startFrame: 0, samples: new Float32Array(1601) },
      { startFrame: 0, samples: new Float32Array([Number.NaN]) },
      { startFrame: 0, samples: new Float32Array() }
    ])
      await expect(stream.write(chunk)).rejects.toMatchObject({ code: 'invalid_request' })
    await stream.cancel()
  })

  it('preserves a missing-asset error without retaining its native message', async () => {
    const { client } = await helper(
      `process.stdout.write(${JSON.stringify(lines({ ok: false, error: { code: 'asset_required', message: 'private details' } }))})`
    )
    const stream = await client.transcribeStream(request)
    await expect(stream.ready).rejects.toMatchObject({ code: 'asset_required', message: 'asset_required' })
    await expect(stream.completed).rejects.toMatchObject({ code: 'asset_required' })
    await stream.closed
  })

  it('reports the helper error to a writer whose pipe closed before the error arrived', async () => {
    const { client } = await helper(`
      process.stdout.write(${JSON.stringify(lines(ready))});
      process.stdin.once('data',()=>{
        process.stdin.on('error',()=>{});process.stdin.destroy();try{require('node:fs').closeSync(0)}catch{}
        setTimeout(()=>process.stdout.write(${JSON.stringify(
          lines({ ok: false, error: { code: 'transcription_failed', message: 'private details' } })
        )},()=>process.exit(0)),100);
      });
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    const samples = new Float32Array(1600).fill(0.25)
    const write = (async () => {
      for (let index = 0; index < 2000; index += 1) await stream.write({ startFrame: index * 1600, samples })
    })()
    await expect(write).rejects.toMatchObject({ code: 'transcription_failed', message: 'transcription_failed' })
    await expect(stream.completed).rejects.toMatchObject({ code: 'transcription_failed' })
  })

  it('times out a helper that never becomes ready, but not a person who keeps talking', async () => {
    const stalled = await helper('setInterval(()=>{},1000)', 300)
    const never = await stalled.client.transcribeStream(request)
    await expect(never.ready).rejects.toMatchObject({ code: 'timeout' })
    await never.closed

    const talking = await helper(recogniser, 300)
    const stream = await talking.client.transcribeStream(request)
    await stream.ready
    await new Promise((resolve) => setTimeout(resolve, 500))
    await stream.write({ startFrame: 0, samples: new Float32Array([0.25]) })
    await stream.finish()
    await expect(stream.completed).resolves.toMatchObject({ text: '你好世界' })
  })

  it('times out a helper that never returns the final result', async () => {
    const { client } = await helper(
      `process.stdout.write(${JSON.stringify(lines(ready))});setInterval(()=>{},1000)`,
      300
    )
    const stream = await client.transcribeStream(request)
    await stream.ready
    await stream.write({ startFrame: 0, samples: new Float32Array([0.25]) })
    await stream.finish()
    await expect(stream.completed).rejects.toMatchObject({ code: 'timeout' })
    await stream.closed
  })

  it('waits for native cleanup when cancelled while recording', async () => {
    const { directory, client } = await helper(`
      const fs=require('node:fs'), path=require('node:path');
      process.stdout.on('error',()=>{});
      process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(path.join(__dirname,'closed'),'yes');process.exit(0)},80));
      process.stdout.write(${JSON.stringify(lines(ready, revision(1, '你')))});
    `)
    const controller = new AbortController()
    const stream = await client.transcribeStream(request, { signal: controller.signal })
    await stream.ready
    controller.abort()
    await stream.closed
    expect(await readFile(join(directory, 'closed'), 'utf8')).toBe('yes')
    await expect(stream.completed).rejects.toMatchObject({ code: 'cancelled' })
    await expect(stream.write({ startFrame: 0, samples: new Float32Array([0.1]) })).rejects.toMatchObject({
      code: 'cancelled'
    })
    await stream.cancel()
  })

  it('rejects a crash even with a valid result and keeps native diagnostics private', async () => {
    const { client } = await helper(`
      process.stderr.write('private transcript');
      process.stdout.write(${JSON.stringify(lines(ready))});
      process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(lines(revision(1, '你好世界', 4, true), result))},()=>process.exit(2)));
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    await stream.finish()
    await expect(stream.completed).rejects.toMatchObject({
      code: 'native_helper_failed',
      message: 'native_helper_failed'
    })
  })

  it.each([
    ['no revisions', lines()],
    ['only provisional revisions', lines(revision(1, '你', 0, false))],
    ['revoked revisions', lines(revision(1, '你', 0, false), revision(2, '', 0, false))]
  ])('accepts an empty transcript with %s', async (_label, emitted) => {
    const emptyResult = { ok: true, value: { operation: 'transcribe_stream', result: { locale: 'zh_CN', text: '' } } }
    const { client } = await helper(`
      process.stdout.write(${JSON.stringify(lines(ready))});
      process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(emitted + lines(emptyResult))}));
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    await stream.finish()
    await expect(stream.completed).resolves.toEqual({ locale: 'zh_CN', text: '' })
  })

  it('rejects a final revision emitted before audio input ends', async () => {
    const { client } = await helper(`
      process.stdout.write(${JSON.stringify(lines(ready, revision(1, '你好', 2, true)))});
      setInterval(()=>{},1000);
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    await expect(stream.completed).rejects.toMatchObject({ code: 'native_helper_failed' })
    await stream.closed
  })

  it.each([
    ['revision after final', lines(revision(1, '你好世界', 4, true), revision(2, '你好世界啊', 5, false), result)],
    ['final with provisional tail', lines(revision(1, '你好世界', 2, true), result)],
    ['non-empty result without final', lines(result)],
    ['non-empty result after provisional only', lines(revision(1, '你好世界', 0, false), result)],
    ['mismatched final text', lines(revision(1, '你好', 2, true), result)],
    [
      'final without text',
      lines(revision(1, '', 0, true), {
        ok: true,
        value: { operation: 'transcribe_stream', result: { locale: 'zh_CN', text: '' } }
      })
    ],
    [
      'empty result after final',
      lines(revision(1, '你好', 2, true), {
        ok: true,
        value: { operation: 'transcribe_stream', result: { locale: 'zh_CN', text: '' } }
      })
    ]
  ])('rejects invalid terminal revision sequence: %s', async (_label, tail) => {
    const { client } = await helper(`
      process.stdout.write(${JSON.stringify(lines(ready))});
      process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(tail)}));
    `)
    const stream = await client.transcribeStream(request)
    await stream.ready
    await stream.finish()
    await expect(stream.completed).rejects.toMatchObject({ code: 'native_helper_failed' })
    await stream.closed
  })

  it('stalls writes when the helper stops reading stdin and unblocks cleanly on cancel', async () => {
    const { client } = await helper(`
      process.stdin.pause();
      process.stdout.write(${JSON.stringify(lines(ready))});
      process.on('SIGTERM',()=>process.exit(0));
      setInterval(()=>{},1000);
    `)
    const controller = new AbortController()
    const stream = await client.transcribeStream(request, { signal: controller.signal })
    await stream.ready
    const samples = new Float32Array(1600).fill(0.25)
    let written = 0
    let stalled = false
    const writer = (async () => {
      for (let index = 0; index < 100; index += 1) {
        const write = stream.write({ startFrame: index * 1600, samples })
        if (!stalled) {
          const outcome = await Promise.race([
            write.then(() => 'wrote' as const),
            new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), 250))
          ])
          if (outcome === 'stalled') {
            stalled = true
            controller.abort()
            await write
            return
          }
          written += 1
        } else {
          await write
        }
      }
    })()
    await expect(writer).rejects.toMatchObject({ code: 'cancelled' })
    expect(stalled).toBe(true)
    expect(written).toBeLessThan(32)
    await expect(stream.completed).rejects.toMatchObject({ code: 'cancelled' })
    await stream.closed
  })
})
