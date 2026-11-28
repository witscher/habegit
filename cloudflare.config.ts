// D1 schema migrations live in ./migrations — apply with:
//   cf d1 migrations apply <database-id> --dir migrations
import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	accountId: "d720debfd5c7682522c61f447924021f",
	worker: {
		name: "habegit",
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
			"habegit.davebuilds.net",
		],
		triggers: [
			triggers.queue({
				maxBatchSize: 5,
				maxRetries: 3,
				name: "habegit-events",
			}),
		],
		env: {
			ACCESS_TEAM_DOMAIN: bindings.text("https://purple-dew-60b2.cloudflareaccess.com"),
			ACCESS_AUD: bindings.text("131a34d53cc974fd35c765ae09e7cc9e9727afd531cab6f7d760d1eb5b9ff67a"),
			PUBLIC_URL: bindings.text("https://habegit.davebuilds.net"),
			DB: bindings.d1({
				name: "habegit",
				id: "2a398299-a81c-4bef-8524-4fefc7596817",
			}),
			BLOBS: bindings.r2({
				name: "habegit-objects",
			}),
			EVENTS: bindings.queue({
				name: "habegit-events",
			}),
			REPO: bindings.durableObject({
				worker: "habegit",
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
