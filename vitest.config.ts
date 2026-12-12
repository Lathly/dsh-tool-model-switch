/**
 * Vitest entry for a package that lives outside the harness monorepo.
 *
 * The harness root does not discover this directory, so the suite runs from
 * here: `pnpm exec vitest run`.
 *
 * Resolution is deliberately NOT done with an alias list. `@deepseek-ai/*`
 * resolves through this checkout's `node_modules`, which links into the sibling
 * harness checkout: 60 direct links to the packages this plugin and its tests
 * import, plus a `@deepseek-ai` fallback link mirroring pnpm's private hoist
 * (`../deepseek-harness/node_modules/.pnpm/node_modules/@deepseek-ai`) so
 * transitive names resolve the way they do inside the monorepo. Subpath exports
 * (`@deepseek-ai/dsh-tools/pipeline`, `.../types`) then follow each package's
 * own exports map, exactly as the web profile resolves them
 * (`~/.dsh/profiles/web/pnpm-workspace.yaml` pins every `@deepseek-ai/*` to a
 * `link:` under this same checkout).
 *
 * A name → path alias list was tried and is a trap: vite matches aliases as
 * prefixes in declaration order, so a bare `@deepseek-ai/dsh-tools` entry
 * rewrites `@deepseek-ai/dsh-tools/pipeline` into `<file>/pipeline` and dies
 * with ENOTDIR. With 64 specifiers across 47 packages in the mounted graph,
 * keeping that list ordered was not a maintenance plan, it was a landmine.
 *
 * The single remaining alias is this package's own name, aliased to `src` so a
 * test run reflects the source being edited rather than a stale `lib/` build.
 * @module vitest.config
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@deepseek-ai\/dsh-tool-model-switch$/,
        replacement: `${__dirname}/src/index.ts`,
      },
    ],
  },
  test: {
    include: ['tests/**/*.spec.ts'],
  },
})
