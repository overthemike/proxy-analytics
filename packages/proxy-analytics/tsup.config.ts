import { defineConfig } from 'tsup'

export default defineConfig((options) => ({
	entry: { index: 'src/index.ts' },
	format: ['esm', 'cjs'],
	dts: true,
	sourcemap: true,
	// Don't wipe dist/ in watch mode: apps linked to this package (the
	// playground) would fail to resolve it while the first rebuild runs.
	clean: !options.watch,
	target: 'es2020',
	treeshake: true,
}))
