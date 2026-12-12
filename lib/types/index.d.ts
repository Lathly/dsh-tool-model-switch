/**
 * Model-facing session model routing. `switch_model` moves the calling session
 * to another provider/model route through the Host's `sessionController`
 * service, which resolves the selection against the model route, installs it
 * for the Session's next request, and persists it as the deployment default
 * for new sessions. `list_models` reports the routable providers and models
 * so the agent can pick a route. Deployments that mount no session controller
 * (headless, SDK) fail the calls loudly at call time. Named exports preserve
 * loader injection metadata.
 *
 * The two halves live on different services as of DSH 0.3.0: the read side
 * (the catalog) belongs to the `modelController` service — `catalog()` behind
 * the `models` remote namespace, `packages/api/settings-controller/src/models.ts:144`
 * — while `session/selectModel` stayed on `sessionController`. The package that
 * declares it is `@deepseek-ai/dsh-api-settings-controller`, whose `SettingsController`
 * is a sibling that exposes settings documents, not models.
 * A build pinned to the pre-0.3.0 layout calls `sessionController.modelCatalog()`
 * and fails at call time with `controller.modelCatalog is not a function` —
 * `switch_model` survives that break and `list_models` does not, which is why
 * the catalog is read through one helper naming both halves.
 * Type-only imports keep both packages out of the runtime dependency set.
 *
 * `switch_model` runs a switch-time fallback ladder: the requested route is
 * tried first, then each entry of the plugin's `fallback` config (priority 1,
 * 2, ...). The first route live in the controller's catalog wins; when none of
 * the candidates are live the call fails with the catalog's provider-failure
 * messages. An in-turn retry (the response itself dying mid-stream) is not
 * reachable from the plugin layer and is tracked separately.
 * @module @deepseek-ai/dsh-tool-model-switch
 */
import type { Context } from '@deepseek-ai/cordis';
import type { StandardSchemaV1 } from '@standard-schema/spec';
export declare const name = "tool-model-switch";
export declare const inject: string[];
/** One alternative route the fallback ladder can fall back to. */
export interface FallbackRoute {
    /** Registered provider route id, for example `llamacpp` or `xai`. */
    provider: string;
    /** Provider-owned model id, for example `Qwen3.8-27B-Ridge` or `grok-4.6`. */
    model: string;
    /** Adapter-owned reasoning effort; omit to follow the provider default. */
    reasoning_effort?: string;
}
/**
 * Plugin config, supplied by the row the deployment mounts the plugin on.
 * `fallback` is the priority ladder `switch_model` walks when the requested
 * route is not live. Omit (or leave empty) for no fallback — the requested
 * route is then the only candidate and the call fails if it is not live.
 */
export interface Config {
    fallback?: readonly FallbackRoute[];
}
/**
 * Validate the row config. Throws with a fixed, deployment-actionable message
 * on a malformed `fallback` list so a misconfiguration fails loud at load.
 */
export declare function validateConfig(value: unknown): Config;
/**
 * Standard-schema validator the composition reads as `Plugin.Config` and applies
 * to the row's config before the plugin starts (`runtime.Config['~standard'].validate`),
 * so the priority list is validated at load rather than trusted raw. Mirrors
 * {@link validateConfig}; `apply` re-validates regardless, so this is belt and
 * braces.
 *
 * The envelope is the standard-schema v1 shape cordis expects. Returning the
 * validated config directly — which is what this export did until DSH 0.3.0 —
 * made `resolveConfig()` read `result.issues` as absent and then hand back
 * `result.value`: an `undefined` the plugin silently degraded into "no fallback
 * configured", collapsing the ladder to the requested route with no error.
 */
export declare const Config: StandardSchemaV1<unknown, Config>;
/**
 * Register the `switch_model` and `list_models` tools on `ctx.tools`. Both
 * delegate to Host services lazily — the catalog through `modelController`,
 * the selection through `sessionController` — so the package mounts in every
 * preset; only a call in a deployment lacking the service it needs fails.
 * @param ctx - registrant context carrying the tool registry.
 * @param config - the row config, validated; its `fallback` list drives the ladder.
 */
export declare function apply(ctx: Context, config?: Config): void;
//# sourceMappingURL=index.d.ts.map