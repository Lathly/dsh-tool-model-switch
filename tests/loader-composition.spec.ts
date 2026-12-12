/**
 * REAL-composition tier (packages/AGENTS.md): boot a test-only cordis.yml
 * through the Loader — the same mechanism the app uses — with the real tool
 * registry and a stand-in `sessionController` service, and assert the
 * model-visible surface: the registered schemas and the rendered tool results.
 * The stand-in replaces only the web-surface BFF controller (its full
 * dependency stack is external to this package); everything between the
 * composition file and the tool result is the product path.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
// See the note in tool-model-switch.spec.ts: AgentRegistry needs the projection
// registry and the session data service as of 0.3.0.
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
// See the note in tool-model-switch.spec.ts: `Session` is a type at the entry,
// `SessionId` is a runtime brand on the `/types` subpath.
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { SessionSelectModelRequest } from '@deepseek-ai/dsh-api-session-controller'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as ToolModelSwitch from '@deepseek-ai/dsh-tool-model-switch'

const CATALOG: ModelCatalog = {
  default: { provider: 'llama-cpp', model: 'Qwen3.8-27b-Samantha-NVFP4' },
  routableProviders: ['llama-cpp'],
  groups: [{
    id: 'llama-cpp',
    name: 'llama-cpp',
    models: [{ id: 'Qwen3.8-27B-Ridge', name: 'Ridge', description: '27B Ridge fine-tune' }],
  }],
  failures: [],
}

/** Boot-level observation of the stand-in controller, read by the assertions. */
const mockState: { selectCalls: SessionSelectModelRequest[]; catalogCalls: number } = { selectCalls: [], catalogCalls: 0 }

/**
 * Test-only stand-in for the web-surface `sessionController` service: the same
 * method the tools delegate a selection to, plus the separate
 * `settingsController` that owns the catalog as of DSH 0.3.0. Both are provided
 * so the loaded plugin resolves the same two-service shape the web profile has.
 */
const MockSessionController = {
  name: 'mock-session-controller',
  apply(ctx: Context): void {
    ctx.provide('sessionController', {
      async selectModel(request: SessionSelectModelRequest) {
        mockState.selectCalls.push(request)
        return {
          selected: {
            provider: request.provider,
            model: request.model,
            ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
          },
        }
      },
    })
  },
}

/** The catalog half, on its own service — deliberately not on the session controller. */
const MockSettingsController = {
  name: 'mock-settings-controller',
  apply(ctx: Context): void {
    ctx.provide('settingsController', {
      async catalog(): Promise<ModelCatalog> {
        mockState.catalogCalls += 1
        return CATALOG
      },
    })
  },
}

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  mockState.selectCalls = []
  mockState.catalogCalls = 0
})

function agent(ctx: Context): Agent {
  const scope = ctx.plugin(() => {})
  const id = SessionId('model-switch-loader-agent')
  // `Session` has no public constructor as of 0.3.0 (construction moved to the
  // session-store plugin) and neither tool reads it, so a stand-in carries the slot.
  const session = {} as Session
  const value: Agent = {
    id, options: {}, session,
    // `model` is a required Agent field at 0.3.0 and neither tool reads it here.
    // Branded on the Host side, hence the double cast: the fixture states a
    // model id, it does not claim to have minted the Host's brand.
    model: 'Qwen3.8-27B-Ridge' as unknown as Agent['model'],
    inbox: {
      nextTurn: [], nextStep: [],
      clear() {}, append() {}, prepend() {},
      replace: () => false, remove: () => false, splice: () => [],
    },
    status: 'idle', ctx: scope.ctx,
    followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  ctx.agents.register(value)
  return value
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/**
 * Boot a cordis.yml carrying the tool package, optionally beside the two
 * stand-in services the tools delegate to.
 * @param withController - whether the composition mounts the stand-in services.
 * @returns the booted context.
 */
async function boot(withController: boolean): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-model-switch-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-session-data-persisted'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-tool-registry-native'",
    "- name: '@deepseek-ai/dsh-tool-model-switch'",
    ...(withController ? ["- name: 'mock-session-controller'", "- name: 'mock-settings-controller'"] : []),
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-session-data-persisted', PersistedSessionDataService],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-tool-registry-native', NativeToolRegistry],
    ['@deepseek-ai/dsh-tool-model-switch', ToolModelSwitch],
    ['mock-session-controller', MockSessionController],
    ['mock-settings-controller', MockSettingsController],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

/**
 * Execute one tool through the batch surface and return its single result.
 *
 * As of DSH 0.3.0 `ctx.tools.execute` takes `{ calls, signal, agent }` — a
 * batch of `ToolCallBlock`s whose `arguments` are raw JSON strings — and returns
 * `{ results, additionalContexts, concluded }`. The helper keeps the assertions
 * reading like a single call, which is what these tests are about.
 * @param ctx - the booted context.
 * @param agent - the owning agent; omitted for the standalone (no agent) cases.
 * @param name - the tool to call.
 * @param args - the tool arguments, serialised the way a model produces them.
 * @param callId - the correlated call id.
 * @returns the one result of the one-call batch.
 */
async function runTool(
  ctx: Context,
  agent: Agent | undefined,
  name: string,
  args: object,
  callId: string,
): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(callId), name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent !== undefined ? { agent } : {}),
  })
  return batch.results[0]!.result
}


describe('tool-model-switch through a real Loader composition', () => {
  it('switch_model delegates the normalized request and renders the selection', async () => {
    const ctx = await boot(true)
    const owner = agent(ctx)
    const result = await runTool(ctx, owner, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge', reasoning_effort: 'high' }, 'loader-switch')
    expect(result.isError).toBe(false)
    expect(mockState.selectCalls).toEqual([{
      sessionId: owner.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge', reasoningEffort: 'high',
    }])
    expect(resultText(result)).toBe(
      'Switched this session\'s model to llama-cpp/Qwen3.8-27B-Ridge (reasoning effort high). '
      + 'Effective from the next model request; the default for new sessions now matches this selection.',
    )
  }, 30_000)

  it('list_models renders the catalog through the composed service', async () => {
    const ctx = await boot(true)
    const owner = agent(ctx)
    const result = await runTool(ctx, owner, 'list_models', {}, 'loader-list')
    expect(result.isError).toBe(false)
    expect(mockState.catalogCalls).toBe(1)
    expect(resultText(result)).toBe([
      'Default: llama-cpp/Qwen3.8-27b-Samantha-NVFP4',
      'llama-cpp',
      '  Qwen3.8-27B-Ridge — 27B Ridge fine-tune',
    ].join('\n'))
  }, 30_000)

  it('a controller-less composition fails both calls at call time', async () => {
    const ctx = await boot(false)
    const owner = agent(ctx)
    const switched = await runTool(ctx, owner, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'loader-no-controller-switch')
    expect(switched.isError).toBe(true)
    expect(resultText(switched)).toContain('switch_model: the session controller is not available in this deployment')
    const listed = await runTool(ctx, owner, 'list_models', {}, 'loader-no-controller-list')
    expect(listed.isError).toBe(true)
    expect(resultText(listed)).toContain('list_models: the session controller is not available in this deployment')
    expect(mockState.selectCalls).toEqual([])
    expect(mockState.catalogCalls).toBe(0)
  }, 30_000)
})
