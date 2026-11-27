// D1 schema migrations live in ./migrations — apply with:
//   cf d1 migrations apply <database-id> --dir migrations
import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	accountId: "d720debfd5c7682522c61f447924021f",
	worker: {
		name: "githab",
		compatibilityDate: "2026-10-01",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		workersDev: false,
		limits: {
			cpuMs: 300000,
		},
		observability: {
			enabled: true,
		},
		domains: [
			"githab.davebuilds.net",
		],
		triggers: [
			triggers.queue({
				maxBatchSize: 5,
				maxRetries: 3,
				name: "githab-events",
			}),
		],
		env: {
			ACCESS_TEAM_DOMAIN: bindings.text("https://purple-dew-60b2.cloudflareaccess.com"),
			ACCESS_AUD: bindings.text("131a34d53cc974fd35c765ae09e7cc9e9727afd531cab6f7d760d1eb5b9ff67a"),
			PUBLIC_URL: bindings.text("https://githab.davebuilds.net"),
			DB: bindings.d1({
				name: "githab",
				id: "758f4bff-30e7-4e88-af67-1a012ad4da01",
			}),
			BLOBS: bindings.r2({
				name: "githab-objects",
			}),
			EVENTS: bindings.queue({
				name: "githab-events",
			}),
			REPO: bindings.durableObject({
				worker: "githab",
				exportName: "RepoStore",
			}),
			ASSETS: bindings.assets(),
			ENCRYPTION_KEY: bindings.secret(),
		},
		exports: {
			RepoStore: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
