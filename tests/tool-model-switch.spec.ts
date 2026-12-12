/**
 * Unit tier for the two model-routing tools: registration surface, delegation
 * to the Host services, the pinned model-visible result texts, and the
 * call-time failures of a deployment missing the service a call needs. As of
 * DSH 0.3.0 the two halves are two services — `catalog()` on
 * `settingsController`, `selectModel()` on `sessionController` — so the
 * stand-ins are split too: a single object carrying both methods would let a
 * build that still reads `sessionController.modelCatalog()` pass this file.
 * The real services are exercised by the loader-composition spec.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
// As of DSH 0.3.0 AgentRegistry injects `sessionProjections`, and the registry
// is provided by a sibling plugin — the same two rows upstream's own agent
// tests mount (packages/core/agent/tests/agent-initiator.spec.ts:21-23).
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
// `ctx.tools.execute` now resolves through a selected root registry, so a
// composition that means to *run* a tool loads the native one — as upstream's
// own tools tests do (packages/core/tools/tests/registry-composition.spec.ts:33).
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
// `Session` is type-only at the package entry as of 0.3.0; the `SessionId`
// brand is a runtime function and lives on the sanctioned `/types` subpath.
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { SessionSelectModelRequest } from '@deepseek-ai/dsh-api-session-controller'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
// `ctx.tools.schemas()` is gone at 0.3.0: the surface is `getAll()` returning
// definitions, projected to model-visible schemas with the exported helper —
// the same pairing upstream's own tools tests use
// (packages/core/tools/tests/tools.spec.ts:2320).
import ToolRuntime, { projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
// `ToolSchema` — the model-visible {name, description, parameters} shape — is
// an llm value type, which is what `projectToolSchema()` returns.
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import * as ToolModelSwitch from '@deepseek-ai/dsh-tool-model-switch'

/** The catalog every list_models assertion renders against. */
const CATALOG: ModelCatalog = {
  default: { provider: 'llama-cpp', model: 'Qwen3.8-27b-Samantha-NVFP4' },
  routableProviders: ['llama-cpp', 'openai'],
  groups: [
    {
      id: 'llama-cpp',
      name: 'llama-cpp',
      models: [
        { id: 'Qwen3.8-27B-Ridge', name: 'Ridge', description: '27B Ridge fine-tune' },
        { id: 'Qwen3.8-27b-Samantha-NVFP4', name: 'Samantha' },
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: [{ id: 'gpt-x', name: 'GPT-X', description: 'cloud model' }],
    },
  ],
  failures: [{ id: 'anthropic', name: 'Anthropic', message: 'catalog load failed' }],
}

interface MockControllerState {
  selectCalls: SessionSelectModelRequest[]
  catalogCalls: number
}

/** One controller stand-in recording its calls and optionally failing selectModel. */
function mockController(selectError?: Error): { state: MockControllerState; sessionController: unknown; settingsController: unknown } {
  const state: MockControllerState = { selectCalls: [], catalogCalls: 0 }
  const sessionController = {
    async selectModel(request: SessionSelectModelRequest) {
      state.selectCalls.push(request)
      if (selectError !== undefined) throw selectError
      return {
        selected: {
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
        },
      }
    },
  }
  // The catalog is its own service: the session controller deliberately carries
  // no catalog method, so a regression to the pre-0.3.0 call shape fails here.
  const settingsController = {
    async catalog(): Promise<ModelCatalog> {
      state.catalogCalls += 1
      return CATALOG
    },
  }
  return { state, sessionController, settingsController }
}

interface Bench {
  ctx: Context
  agent: Agent
  mock: MockControllerState
  /** Unload the `dsh-tool-model-switch` fiber on its own, without the bench. */
  disposeToolFiber: () => Promise<void>
}

/** Boot tools + agent registry, mount the tool package, and optionally serve the controller. */
async function harness(withController: boolean, selectError?: Error, config?: ToolModelSwitch.Config): Promise<Bench> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  // The root registry is mounted before anything that registers a tool: a later
  // `setRoot()` would take the root with the earlier registrations left behind.
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const mock = mockController(selectError)
  if (withController) {
    ctx.provide('sessionController', mock.sessionController)
    ctx.provide('settingsController', mock.settingsController)
  }
  const fiber = config !== undefined
    ? await ctx.plugin(ToolModelSwitch, config)
    : await ctx.plugin(ToolModelSwitch)
  const id = SessionId('model-switch-agent')
  // Neither tool reads agent.session, and `Session` is a type-only export with
  // no public constructor as of 0.3.0 (construction lives in the session-store
  // plugin), so the agent carries a bare stand-in.
  const agent = { id, session: {} as Session, status: 'idle', ctx } as Agent
  ctx.agents.register(agent)
  return { ctx, agent, mock: mock.state, disposeToolFiber: fiber.dispose }
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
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
 * @returns the one settled `ToolExecutionResult` of the one-call batch. As of
 * 0.3.0 a batch entry is a `{ callId, result }` envelope, so the content and
 * `isError` we assert on sit one level down.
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

describe('dsh-tool-model-switch registration', () => {
  it('registers switch_model and list_models with the pinned descriptions', async () => {
    const { ctx } = await harness(true)
    const schemas = Object.fromEntries(
      ctx.tools.getAll().map(tool => {
        const schema = projectToolSchema(tool, true)
        return [schema.name, schema]
      }),
    )
    expect(schemas['switch_model']?.description).toContain('Switch the LLM model that this session runs on')
    expect(schemas['switch_model']?.description).toContain('Call list_models first')
    expect(schemas['list_models']?.description).toBe('List the LLM providers and models this deployment can route to, the current default selection, and any providers whose catalog failed to load. Call it before switch_model.')
    const switchSchema: ToolSchema | undefined = ctx.tools.getAll()
      .filter(tool => tool.name === 'switch_model')
      .map(tool => projectToolSchema(tool, true))[0]
    const parameters = switchSchema?.parameters as { properties?: Record<string, unknown>; required?: string[] } | undefined
    const props = parameters?.properties ?? {}
    expect(Object.keys(props)).toEqual(['provider', 'model', 'reasoning_effort'])
    expect(props['provider']).toEqual(expect.objectContaining({ type: 'string' }))
    expect(props['model']).toEqual(expect.objectContaining({ type: 'string' }))
    expect(props['reasoning_effort']).toEqual(expect.objectContaining({ type: 'string' }))
    expect(parameters?.required).toEqual(['provider', 'model'])
    expect(schemas['list_models']?.parameters?.properties ?? {}).toEqual({})
    expect(ctx.tools.get('switch_model')?.presentCall?.({ provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' })).toEqual({
      card: 'generic', title: 'Switch session model', kind: 'other', rawInput: { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' },
    })
    expect(ctx.tools.get('list_models')?.presentCall?.({})).toEqual({
      card: 'generic', title: 'List available models', kind: 'other', rawInput: {},
    })
  })

  it('unloading the tool fiber removes both tools (HMR safety)', async () => {
    // Booted through the shared harness: as of 0.3.0 the tool registry is only
    // visible through a composition that has the projection and agent services
    // standing, so a bare three-plugin context sees no `ctx.tools` at all.
    const { ctx, disposeToolFiber } = await harness(true)
    const names = () => ctx.tools.getAll().map(tool => tool.name)
    expect(names()).toEqual(expect.arrayContaining(['switch_model', 'list_models']))
    await disposeToolFiber()
    expect(names()).not.toEqual(expect.arrayContaining(['switch_model', 'list_models']))
  })
})

describe('switch_model', () => {
  it('delegates the normalized request to the controller and renders the selection', async () => {
    const { ctx, agent, mock } = await harness(true)
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'switch-plain')
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }])
    expect(resultText(result)).toBe(
      'Switched this session\'s model to llama-cpp/Qwen3.8-27B-Ridge. '
      + 'Effective from the next model request; the default for new sessions now matches this selection.',
    )
  })

  it('carries reasoning_effort through and renders it when the controller echoes it back', async () => {
    const { ctx, agent, mock } = await harness(true)
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge', reasoning_effort: 'high' }, 'switch-effort')
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge', reasoningEffort: 'high' }])
    expect(resultText(result)).toBe(
      'Switched this session\'s model to llama-cpp/Qwen3.8-27B-Ridge (reasoning effort high). '
      + 'Effective from the next model request; the default for new sessions now matches this selection.',
    )
  })

  it('omits an empty-string reasoning_effort from the request', async () => {
    const { ctx, agent, mock } = await harness(true)
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge', reasoning_effort: '' }, 'switch-empty-effort')
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }])
  })

  it('rejects a call without an owning agent session', async () => {
    const { ctx } = await harness(true)
    // No owning agent on purpose: the standalone branch must fail at call time.
    const result = await runTool(ctx, undefined, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'switch-no-agent')
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('switch_model: no agent context for this call')
  })

  it('fails at call time in a controller-less deployment', async () => {
    const { ctx, agent, mock } = await harness(false)
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'switch-no-controller')
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('switch_model: the session controller is not available in this deployment')
    expect(mock.selectCalls).toEqual([])
  })

  it('rejects an unavailable route at the availability gate when no fallback is configured', async () => {
    const { ctx, agent, mock } = await harness(true)
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'nope' }, 'switch-unavailable')
    // `nope` is not in the catalog and no `fallback` is configured, so the only
    // candidate is unavailable and the tool fails before any `selectModel`.
    expect(result.isError).toBe(true)
    expect(mock.selectCalls).toEqual([])
    expect(resultText(result)).toContain('none of the 1 candidate route(s) are currently available')
  })

  it('propagates the controller rejection when the catalog is optimistic', async () => {
    const unavailable = new Error('session/model-unavailable: llama-cpp rejected the route at commit time')
    const { ctx, agent, mock } = await harness(true, unavailable)
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'switch-rejected')
    // The catalog lists the route, so the ladder delegates; the controller's
    // rejection then surfaces.
    expect(result.isError).toBe(true)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }])
    expect(resultText(result)).toContain('session/model-unavailable: llama-cpp rejected the route at commit time')
  })
})

describe('switch_model fallback ladder', () => {
  it('uses the requested route when it is live, even with a fallback configured', async () => {
    const { ctx, agent, mock } = await harness(
      true,
      undefined,
      { fallback: [{ provider: 'openai', model: 'gpt-x' }] },
    )
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'fb-live-requested')
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }])
    expect(resultText(result)).toBe(
      'Switched this session\'s model to llama-cpp/Qwen3.8-27B-Ridge. '
      + 'Effective from the next model request; the default for new sessions now matches this selection.',
    )
  })

  it('falls back to the first live route when the requested route is dead', async () => {
    const { ctx, agent, mock } = await harness(
      true,
      undefined,
      {
        fallback: [
          { provider: 'llama-cpp', model: 'Qwen3.8-27b-Samantha-NVFP4' },
          { provider: 'openai', model: 'gpt-x' },
        ],
      },
    )
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'xai', model: 'grok-gone' }, 'fb-first-live')
    // `xai` is not in the catalog, so the first live fallback (Samantha) wins.
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27b-Samantha-NVFP4' }])
    const text = resultText(result)
    expect(text).toContain('llama-cpp/Qwen3.8-27b-Samantha-NVFP4')
    expect(text).toContain('priority 1 of 2 was used instead')
  })

  it('walks the ladder until the first live route, skipping dead fallback entries', async () => {
    const { ctx, agent, mock } = await harness(
      true,
      undefined,
      {
        fallback: [
          { provider: 'anthropic', model: 'claude-x' }, // dead: in `failures`
          { provider: 'openai', model: 'gpt-x' },       // live
        ],
      },
    )
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'xai', model: 'grok-gone' }, 'fb-skip-dead')
    // Priority 1 (anthropic) is dead; priority 2 (openai) is live.
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'openai', model: 'gpt-x' }])
    const text = resultText(result)
    expect(text).toContain('openai/gpt-x')
    expect(text).toContain('priority 2 of 2 was used instead')
  })

  it('fails loud when every candidate route is dead, naming the catalog failures', async () => {
    const { ctx, agent, mock } = await harness(
      true,
      undefined,
      { fallback: [{ provider: 'anthropic', model: 'claude-x' }] },
    )
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'xai', model: 'grok-gone' }, 'fb-all-dead')
    // Both candidates are dead (xai not in catalog; anthropic in failures).
    expect(result.isError).toBe(true)
    expect(mock.selectCalls).toEqual([])
    const text = resultText(result)
    expect(text).toContain('none of the 2 candidate route(s) are currently available')
    expect(text).toContain('anthropic — catalog load failed')
  })

  it('dedupes a fallback entry that repeats the requested route', async () => {
    const { ctx, agent, mock } = await harness(
      true,
      undefined,
      { fallback: [{ provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }] },
    )
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }, 'fb-dedupe')
    // The requested route is live; the duplicate fallback is ignored, so no
    // fallback note is appended.
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'llama-cpp', model: 'Qwen3.8-27B-Ridge' }])
    expect(resultText(result)).not.toContain('was used instead')
  })

  it('carries a fallback route\'s reasoning effort into the delegated request', async () => {
    const { ctx, agent, mock } = await harness(
      true,
      undefined,
      { fallback: [{ provider: 'openai', model: 'gpt-x', reasoning_effort: 'high' }] },
    )
    const result = await runTool(ctx, agent, 'switch_model', { provider: 'xai', model: 'grok-gone' }, 'fb-effort')
    // The requested route is dead; the live fallback carries its effort.
    expect(result.isError).toBe(false)
    expect(mock.selectCalls).toEqual([{ sessionId: agent.id, provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' }])
    expect(resultText(result)).toContain('openai/gpt-x (reasoning effort high)')
    expect(resultText(result)).toContain('priority 1 of 1 was used instead')
  })
})

describe('config validation', () => {
  it('accepts an omitted config', () => {
    expect(ToolModelSwitch.validateConfig(undefined)).toEqual({})
  })

  it('accepts an empty fallback list', () => {
    expect(ToolModelSwitch.validateConfig({ fallback: [] })).toEqual({ fallback: [] })
  })

  it('rejects a non-object config', () => {
    expect(() => ToolModelSwitch.validateConfig('x')).toThrow(
      'tool-model-switch: config must be an object with an optional `fallback` list',
    )
  })

  it('rejects a non-list fallback', () => {
    expect(() => ToolModelSwitch.validateConfig({ fallback: 'nope' })).toThrow(
      'tool-model-switch: `fallback` must be a list of `{ provider, model }` routes',
    )
  })

  it('rejects a fallback entry with a missing provider', () => {
    expect(() => ToolModelSwitch.validateConfig({ fallback: [{ model: 'gpt-x' }] })).toThrow(
      'tool-model-switch: fallback entry 1 has a missing or non-string `provider`',
    )
  })

  it('rejects a fallback entry with a non-string model', () => {
    expect(() => ToolModelSwitch.validateConfig({ fallback: [{ provider: 'openai', model: 7 }] })).toThrow(
      'tool-model-switch: fallback entry 1 has a missing or non-string `model`',
    )
  })

  it('rejects a fallback entry with a non-string reasoning_effort', () => {
    expect(() =>
      ToolModelSwitch.validateConfig({ fallback: [{ provider: 'openai', model: 'gpt-x', reasoning_effort: 1 }] }),
    ).toThrow('tool-model-switch: fallback entry 1 has a non-string `reasoning_effort`')
  })
})

describe('list_models', () => {
  it('renders the default, the provider groups, and the catalog failures', async () => {
    const { ctx, agent, mock } = await harness(true)
    const result = await runTool(ctx, agent, 'list_models', {}, 'list-1')
    expect(result.isError).toBe(false)
    expect(mock.catalogCalls).toBe(1)
    expect(resultText(result)).toBe([
      'Default: llama-cpp/Qwen3.8-27b-Samantha-NVFP4',
      'llama-cpp',
      '  Qwen3.8-27B-Ridge — 27B Ridge fine-tune',
      '  Qwen3.8-27b-Samantha-NVFP4',
      'openai (OpenAI):',
      '  gpt-x — cloud model',
      'unavailable: anthropic — catalog load failed',
    ].join('\n'))
  })

  it('fails at call time in a controller-less deployment', async () => {
    const { ctx, agent, mock } = await harness(false)
    const result = await runTool(ctx, agent, 'list_models', {}, 'list-no-controller')
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('list_models: the session controller is not available in this deployment')
    expect(mock.catalogCalls).toBe(0)
  })
})
