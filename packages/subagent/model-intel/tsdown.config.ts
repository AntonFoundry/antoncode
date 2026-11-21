import { defineConfig } from 'tsdown'

const entry = (path: string) => ({
  entry: [path],
  outDir: 'lib',
  format: ['esm'] as const,
  platform: 'node' as const,
  target: 'es2024' as const,
  fixedExtension: false,
  dts: false,
  clean: false,
})

/** Build independent service and explicit research entry points. */
export default defineConfig([
  entry('lib/types/index.js'),
  entry('lib/types/research-refresh.js'),
  entry('lib/types/calibration-tasks.js'),
  entry('lib/types/calibration-store.js'),
  entry('lib/types/calibration-runner.js'),
  entry('lib/types/calibration-tool.js'),
])
