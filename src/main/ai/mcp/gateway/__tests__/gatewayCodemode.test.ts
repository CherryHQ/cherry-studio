import { MAX_STORE_TOTAL_CHARS } from '@earendil-works/pi-codemode'
import type { CallToolResult, InputRequiredResult, Tool } from '@modelcontextprotocol/server'
import { describe, expect, it, vi } from 'vitest'

import { applyCodemodeStoreWrites, runGatewayCodemode } from '../gatewayCodemode'
import type { GatewayMappedTool } from '../types'

function makeMapped(
  canonicalKey: string,
  wireName: string,
  serverDisplayName: string,
  description: string,
  options: { wirePrefix?: string; inputSchema?: Tool['inputSchema'] } = {}
): GatewayMappedTool {
  const rawToolName = canonicalKey.split('/').pop() ?? canonicalKey
  return {
    wireName,
    descriptor: {
      canonicalKey,
      wirePrefix: options.wirePrefix ?? serverDisplayName.toLowerCase(),
      rawToolName,
      serverDisplayName,
      displayName: rawToolName,
      target: { kind: 'skills' },
      tool: {
        name: rawToolName,
        description,
        inputSchema: options.inputSchema ?? {
          type: 'object',
          properties: { value: { type: 'string' } }
        }
      },
      providerId: 'test'
    }
  }
}

describe('gatewayCodemode', () => {
  it('runs scripts in an isolated QuickJS sandbox without Node/browser globals and supports discovery globals', async () => {
    const mappedTools = [
      makeMapped('ext:gh/list_issues', 'ext_github__list_issues', 'GitHub', 'List repository issues', {
        wirePrefix: 'ext_github',
        inputSchema: {
          type: 'object',
          properties: { repo: { type: 'string', description: 'Repository slug' } },
          required: ['repo']
        }
      })
    ]

    const result = await runGatewayCodemode({
      code: `
        const envCheck = {
          hasProcess: typeof process !== 'undefined',
          hasRequire: typeof require !== 'undefined',
          hasFetch: typeof fetch !== 'undefined'
        };
        const apiInfo = await api('GitHub');
        const found = await searchTools('issues');
        return { envCheck, apiInfo, foundCount: found.length };
      `,
      mappedTools,
      instructionSections: [{ label: 'GitHub', text: 'Use owner/repo format.' }],
      signal: new AbortController().signal,
      executeTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
    })

    expect(result.isError).toBeUndefined()
    const payload = JSON.parse((result.content[0] as { type: 'text'; text: string }).text) as {
      envCheck: Record<string, boolean>
      apiInfo: string
      foundCount: number
    }
    expect(payload.envCheck).toEqual({ hasProcess: false, hasRequire: false, hasFetch: false })
    expect(payload.apiInfo).toContain('ext_github__list_issues')
    expect(payload.apiInfo).toContain('repo: string')
    expect(payload.foundCount).toBe(1)
  })

  it('orchestrates parallel tool calls, returns structuredContent/images/console output, and persists store writes', async () => {
    const mappedTools = [
      makeMapped('ext:math/double', 'ext_math__double', 'Math', 'Double a number', { wirePrefix: 'ext_math' }),
      makeMapped('ext:media/chart', 'ext_media__chart', 'Media', 'Render chart image', { wirePrefix: 'ext_media' })
    ]

    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    let persistedStore: Record<string, unknown> = {}
    const executeTool = vi.fn(
      async (entry: GatewayMappedTool, args: Record<string, unknown>): Promise<CallToolResult> => {
        if (entry.wireName === 'ext_math__double') {
          const n = Number(args.n ?? 0)
          return { content: [{ type: 'text', text: String(n * 2) }], structuredContent: { doubled: n * 2 } }
        }
        return { content: [{ type: 'image', data: tinyPngBase64, mimeType: 'image/png' }] }
      }
    )

    const first = await runGatewayCodemode({
      code: `
        const [a, b, img] = await Promise.all([
          tools.ext_math__double({ n: 3 }),
          tools.ext_math.double({ n: 7 }),
          tools.ext_media__chart({})
        ]);
        console.log('sum=', a.doubled + b.doubled);
        image(img);
        store('lastSum', a.doubled + b.doubled);
        return { total: a.doubled + b.doubled };
      `,
      mappedTools,
      signal: new AbortController().signal,
      store: persistedStore,
      onStoreWrites: (writes) => {
        persistedStore = applyCodemodeStoreWrites(persistedStore, writes)
      },
      executeTool
    })

    expect(first.isError).toBeUndefined()
    expect(executeTool).toHaveBeenCalledTimes(3)
    expect(first.content[0]).toMatchObject({ type: 'text' })
    const text = (first.content[0] as { type: 'text'; text: string }).text
    expect(text).toContain('"total": 20')
    expect(text).toContain('<console_output>\nsum= 20\n</console_output>')
    expect(first.content[1]).toEqual({ type: 'image', data: tinyPngBase64, mimeType: 'image/png' })
    expect(persistedStore).toEqual({ lastSum: 20 })

    const second = await runGatewayCodemode({
      code: `return load('lastSum') + 1;`,
      mappedTools,
      signal: new AbortController().signal,
      store: persistedStore,
      executeTool
    })
    expect(second.isError).toBeUndefined()
    expect((second.content[0] as { type: 'text'; text: string }).text).toBe('21')
  })

  it('rejects tool errors and InputRequiredResult inside the script with actionable messages', async () => {
    const mappedTools = [
      makeMapped('ext:srv/fail', 'ext_srv__fail', 'Srv', 'Failing tool', { wirePrefix: 'ext_srv' }),
      makeMapped('ext:srv/ask', 'ext_srv__ask', 'Srv', 'Interactive tool', { wirePrefix: 'ext_srv' })
    ]

    const executeTool = vi.fn(async (entry: GatewayMappedTool): Promise<CallToolResult | InputRequiredResult> => {
      if (entry.wireName === 'ext_srv__fail') {
        return { isError: true, content: [{ type: 'text', text: 'boom from upstream' }] }
      }
      return {
        resultType: 'input_required',
        requestState: 'rs-1',
        inputRequests: {
          confirm: {
            method: 'elicitation/create',
            params: { mode: 'form', message: 'Confirm?', requestedSchema: { type: 'object', properties: {} } }
          }
        }
      }
    })

    const caught = await runGatewayCodemode({
      code: `
        const errors = [];
        try { await tools.ext_srv__fail({}); } catch (e) { errors.push(e.message); }
        try { await tools.ext_srv__ask({}); } catch (e) { errors.push(e.message); }
        return errors;
      `,
      mappedTools,
      signal: new AbortController().signal,
      executeTool
    })

    expect(caught.isError).toBeUndefined()
    const messages = JSON.parse((caught.content[0] as { type: 'text'; text: string }).text) as string[]
    expect(messages[0]).toBe('boom from upstream')
    expect(messages[1]).toContain('tool_invoke')
    expect(messages[1]).toContain('ext_srv__ask')
  })

  it('pauses idle timeout while waiting on approval/elicitation and terminates runaway scripts on timeout', async () => {
    const mappedTools = [
      makeMapped('ext:srv/gated', 'ext_srv__gated', 'Srv', 'Approval gated', { wirePrefix: 'ext_srv' })
    ]

    const pausedOk = await runGatewayCodemode({
      code: `return await tools.ext_srv__gated({});`,
      mappedTools,
      signal: new AbortController().signal,
      idleTimeoutMs: 400,
      maxTotalTimeoutMs: 5_000,
      executeTool: async (_entry, _args, hooks) => {
        hooks.onWaitStart()
        try {
          await new Promise((resolve) => setTimeout(resolve, 650))
        } finally {
          hooks.onWaitEnd()
        }
        return { content: [{ type: 'text', text: 'approved-after-pause' }] }
      }
    })
    expect(pausedOk.isError).toBeUndefined()
    expect((pausedOk.content[0] as { type: 'text'; text: string }).text).toBe('approved-after-pause')

    const timedOut = await runGatewayCodemode({
      code: `while (true) {}`,
      mappedTools,
      signal: new AbortController().signal,
      idleTimeoutMs: 120,
      maxTotalTimeoutMs: 5_000,
      executeTool: vi.fn()
    })
    expect(timedOut.isError).toBe(true)
    expect((timedOut.content[0] as { type: 'text'; text: string }).text).toContain('Script timed out')
  })

  it('honors @options max_output_tokens truncation, rejects invalid options, and bounds store size', async () => {
    const truncated = await runGatewayCodemode({
      code: `// @options: {"max_output_tokens": 20}\nreturn "x".repeat(500);`,
      mappedTools: [],
      signal: new AbortController().signal,
      executeTool: vi.fn()
    })
    expect(truncated.isError).toBeUndefined()
    expect((truncated.content[0] as { type: 'text'; text: string }).text).toContain('truncated output')

    const badOptions = await runGatewayCodemode({
      code: `// @options: {"unknown": 1}\nreturn 1;`,
      mappedTools: [],
      signal: new AbortController().signal,
      executeTool: vi.fn()
    })
    expect(badOptions.isError).toBe(true)
    expect((badOptions.content[0] as { type: 'text'; text: string }).text).toContain('@options only supports')

    const baseStore = { keep: 'ok' }
    const oversized = applyCodemodeStoreWrites(baseStore, {
      set: { huge: 'a'.repeat(MAX_STORE_TOTAL_CHARS + 10) },
      delete: []
    })
    expect(oversized).toEqual(baseStore)
  })

  it('preserves mixed text and image MCP results (e.g. workspace QR auth) while keeping text-only scalar returns', async () => {
    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const mappedTools = [
      makeMapped('workspace/config', 'workspace__config', 'Workspace', 'Manage workspace channels', {
        wirePrefix: 'workspace'
      }),
      makeMapped('ext:notes/ping', 'ext_notes__ping', 'Notes', 'Return plain text', {
        wirePrefix: 'ext_notes'
      })
    ]

    const executeTool = vi.fn(async (entry: GatewayMappedTool): Promise<CallToolResult> => {
      if (entry.wireName === 'workspace__config') {
        return {
          content: [
            {
              type: 'text',
              text: 'WeChat channel created (ID: ch-1). QR code generated — display it to the user so they can scan with WeChat to log in.'
            },
            {
              type: 'image',
              data: tinyPngBase64,
              mimeType: 'image/png'
            }
          ]
        }
      }
      return { content: [{ type: 'text', text: 'pong' }] }
    })

    // Mixed text + image result exposes { text, images, content } so callers can forward QR images via image(),
    // while text-only calls continue returning a plain string.
    const withImage = await runGatewayCodemode({
      code: `
        const ping = await tools.ext_notes__ping({});
        const qr = await tools.workspace__config({ action: 'add_channel', type: 'wechat' });
        if (typeof ping !== 'string') throw new Error('expected scalar string for text-only tool');
        if (!Array.isArray(qr.images) || qr.images.length !== 1) throw new Error('missing QR image');
        if (!Array.isArray(qr.content) || qr.content.length !== 2) throw new Error('missing raw content');
        image(qr.images[0]);
        return { ping, instructions: qr.text };
      `,
      mappedTools,
      signal: new AbortController().signal,
      executeTool
    })

    expect(withImage.isError).toBeUndefined()
    expect(withImage.content).toHaveLength(2)
    expect(withImage.content[0]).toMatchObject({ type: 'text' })
    const summaryText = (withImage.content[0] as { type: 'text'; text: string }).text
    expect(summaryText).toContain('WeChat channel created (ID: ch-1)')
    expect(summaryText).toContain('"ping": "pong"')
    expect(summaryText).not.toContain('not emitted via image(block)')
    expect(withImage.content[1]).toEqual({ type: 'image', data: tinyPngBase64, mimeType: 'image/png' })

    // If a script omits image() after a nested tool returns image(s), surface an actionable hint.
    const omittedImage = await runGatewayCodemode({
      code: `
        const qr = await tools.workspace__config({ action: 'add_channel', type: 'feishu' });
        return qr.text;
      `,
      mappedTools,
      signal: new AbortController().signal,
      executeTool
    })
    expect(omittedImage.isError).toBeUndefined()
    expect(omittedImage.content).toHaveLength(1)
    expect((omittedImage.content[0] as { type: 'text'; text: string }).text).toContain(
      'returned 1 image that the script did not emit via image(block)'
    )
  })

  it('preserves and forwards non-image MCP multimedia (audio, resource, resource_link, SVG) via emitContent with bounds', async () => {
    const mappedTools = [
      makeMapped('ext:media/bundle', 'ext_media__bundle', 'Media', 'Return mixed multimedia', {
        wirePrefix: 'ext_media'
      }),
      makeMapped('ext:media/voice', 'ext_media__voice', 'Media', 'Return single audio clip', {
        wirePrefix: 'ext_media'
      })
    ]

    const audioBlock = {
      type: 'audio' as const,
      data: 'UklGRg==',
      mimeType: 'audio/wav',
      annotations: { audience: ['user' as const] }
    }
    const pdfResource = {
      type: 'resource' as const,
      resource: { uri: 'file:///report.pdf', mimeType: 'application/pdf', blob: 'JVBERi0xLjQ=' }
    }
    const resourceLink = {
      type: 'resource_link' as const,
      uri: 'https://example.com/clip.mp4',
      name: 'clip.mp4',
      mimeType: 'video/mp4'
    }
    const svgImage = {
      type: 'image' as const,
      data: 'PHN2Zy8+',
      mimeType: 'image/svg+xml'
    }

    const executeTool = vi.fn(async (entry: GatewayMappedTool): Promise<CallToolResult> => {
      if (entry.wireName === 'ext_media__voice') {
        return { content: [audioBlock] }
      }
      return {
        content: [{ type: 'text', text: 'Bundle ready' }, audioBlock, pdfResource, resourceLink, svgImage]
      }
    })

    const forwarded = await runGatewayCodemode({
      code: `
        const bundle = await tools.ext_media__bundle({});
        const voice = await tools.ext_media__voice({});
        if (voice.type !== 'audio') throw new Error('expected direct audio block');
        for (const item of bundle.content) {
          if (item.type !== 'text') await emitContent(item);
        }
        return bundle.text;
      `,
      mappedTools,
      signal: new AbortController().signal,
      executeTool
    })

    expect(forwarded.isError).toBeUndefined()
    expect(forwarded.content).toEqual([
      { type: 'text', text: 'Bundle ready' },
      audioBlock,
      pdfResource,
      resourceLink,
      svgImage
    ])

    // Omitting emitContent() on non-text media surfaces an actionable note.
    const omittedMedia = await runGatewayCodemode({
      code: `
        const voice = await tools.ext_media__voice({});
        return voice.mimeType;
      `,
      mappedTools,
      signal: new AbortController().signal,
      executeTool
    })
    expect(omittedMedia.isError).toBeUndefined()
    expect((omittedMedia.content[0] as { type: 'text'; text: string }).text).toContain(
      'non-text MCP content block (audio/resource/resource_link) that the script did not emit'
    )

    // emitContent() rejects invalid blocks and enforces the per-script block count cap.
    const guardChecks = await runGatewayCodemode({
      code: `
        const errs = [];
        try { await emitContent({ type: 'text', text: 'nope' }); } catch (e) { errs.push(e.message); }
        try { await emitContent({ type: 'unknown' }); } catch (e) { errs.push(e.message); }
        for (let i = 0; i < 8; i += 1) {
          await emitContent({ type: 'resource_link', uri: 'https://example.com/' + i, name: 'f' + i });
        }
        try {
          await emitContent({ type: 'resource_link', uri: 'https://example.com/overflow', name: 'overflow' });
        } catch (e) {
          errs.push(e.message);
        }
        return errs;
      `,
      mappedTools: [],
      signal: new AbortController().signal,
      executeTool
    })
    expect(guardChecks.isError).toBeUndefined()
    const errs = JSON.parse((guardChecks.content[0] as { type: 'text'; text: string }).text) as string[]
    expect(errs[0]).toContain('Use text() or return')
    expect(errs[1]).toContain('supports MCP content block types')
    expect(errs[2]).toContain('limit exceeded')
    expect(guardChecks.content).toHaveLength(9) // 1 text + 8 emitted resource_link blocks
  })
})
