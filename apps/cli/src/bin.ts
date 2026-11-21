#!/usr/bin/env node
/**
 * Command-line entry for anton (the DeepSeek Harness CLI, forked and renamed).
 * @module @deepseek-ai/dsh/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

import { getDshRuntimeVersion, loadLayeredEnv, StartupError } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { parseAntonArgs } from './args.ts'
import { reportStartupFailure } from './startup-diagnostics.ts'
import type { RunProfileOptions } from './profile-boot.ts'

/** Installation-owned dependencies supplied by a packaged CLI launcher. */
export type RunCliOptions = Pick<RunProfileOptions, 'packageManager'> & {
  /** Permit plugin commands for Desktop's existing profile; reserved for its installed carrier. */
  manageDesktopProfile?: boolean
}

/**
 * Run the public anton command-line interface.
 * @param options - Package runtime and Desktop profile access supplied by the installation.
 * @returns a promise that settles when the selected command mode finishes.
 */
export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const version = getDshRuntimeVersion()
  const { manageDesktopProfile, ...profileOptions } = options
  const invocation = parseAntonArgs(process.argv.slice(2), version, manageDesktopProfile)

  switch (invocation.mode) {
    case 'profile': {
      const { runProfile } = await import('./profile-boot.ts')
      try {
        await runProfile({
          environment: loadLayeredEnv('dsh'),
          profile: invocation.profile,
          fromDefaultProfile: invocation.fromDefaultProfile,
          patchFiles: invocation.patches,
          args: invocation.args,
          ...profileOptions,
        })
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        await reportStartupFailure(error, { home: resolveDshHome(), version, profile: invocation.profile })
        process.exit(1)
      }
      break
    }
    case 'plugin': {
      const { runPlugin } = await import('./plugin.ts')
      process.exit(await runPlugin(invocation.profile, invocation.args, options.packageManager))
      break
    }
    case 'dump-config': {
      const { runDumpConfig } = await import('./dump-config.ts')
      runDumpConfig(
        invocation.profile,
        invocation.defaultOnly,
        invocation.patches,
        invocation.fromDefaultProfile,
      )
      break
    }
    case 'dump-config-schema': {
      const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
      await runDumpConfigSchema(invocation.profile, invocation.patches, invocation.fromDefaultProfile)
      break
    }
    case 'models': {
      const { runModels } = await import('./models.ts')
      await runModels(invocation.profile)
      break
    }
    case 'opencode-login': {
      const { runOpencodeLogin } = await import('./opencode-login.ts')
      process.exit(await runOpencodeLogin({
        ...(invocation.dshHome === undefined ? {} : { dshHome: invocation.dshHome }),
        ...(invocation.oauthRef === undefined ? {} : { oauthRef: invocation.oauthRef }),
        ...(invocation.consoleBase === undefined ? {} : { consoleBase: invocation.consoleBase }),
        openBrowser: invocation.openBrowser,
        ...(invocation.org === undefined ? {} : { org: invocation.org }),
      }))
      break
    }
    case 'claude-login': {
      const { runClaudeLoginCli } = await import('./claude-login.ts')
      process.exit(await runClaudeLoginCli({
        ...(invocation.dshHome === undefined ? {} : { dshHome: invocation.dshHome }),
        ...(invocation.oauthRef === undefined ? {} : { oauthRef: invocation.oauthRef }),
        ...(invocation.consoleBase === undefined ? {} : { consoleBase: invocation.consoleBase }),
        openBrowser: invocation.openBrowser,
      }))
      break
    }
    case 'anton': {
      const { runAnton } = await import('./anton.ts')
      process.exit(await runAnton(invocation.action, {
        ...invocation.force === true ? { force: true } : {},
        ...invocation.waitSeconds === undefined ? {} : { waitSeconds: invocation.waitSeconds },
      }))
      break
    }
    case 'anton-rebuild': {
      const { cancelRebuild, rebuildStatus, startRebuild } = await import('./anton-rebuild.ts')
      const result = invocation.action === 'start'
        ? await startRebuild({ timeoutMinutes: invocation.timeoutMinutes, checkout: invocation.checkout })
        : invocation.action === 'status'
          ? await rebuildStatus()
          : await cancelRebuild()
      process.exit(result)
      break
    }
    case 'anton-rebuild-supervise': {
      const { superviseRebuild } = await import('./anton-rebuild.ts')
      process.exit(await superviseRebuild(invocation.jobId))
      break
    }
    default:
      invocation satisfies never
      throw new Error(`anton: unhandled invocation mode ${JSON.stringify(invocation)}`)
  }
}

if (import.meta.main) {
  await runCli()
}
