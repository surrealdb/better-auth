import { Surreal } from 'surrealdb';
import { afterAll, describe, it } from 'vitest';
import { surrealAdapter } from './index';

// better-auth 1.4 ships its adapter suite here; 1.5 moved it to
// @better-auth/test-utils, which index.test.ts runs instead.
const harness = 'better-auth/adapters/test';
const legacy = await import(harness).catch(() => null);

describe('better-auth 1.4 adapter suite', async () => {
	if (!legacy) {
		it.skip('needs better-auth 1.4 installed');
		return;
	}
	const db = new Surreal();
	await db.connect(process.env.SURREAL_URL ?? 'ws://127.0.0.1:4321');
	if (process.env.SURREAL_USER && process.env.SURREAL_PASS) {
		await db.signin({
			username: process.env.SURREAL_USER,
			password: process.env.SURREAL_PASS,
		});
	}
	// The suite counts rows, so each run needs an empty database.
	const database = `run_${Date.now()}`;
	await db.use({ namespace: 'legacy', database });
	afterAll(async () => {
		await db.query(`REMOVE DATABASE IF EXISTS ${database}`);
		await db.close();
	});
	await legacy.runAdapterTest({
		getAdapter: async (options = {}) => surrealAdapter({ db })(options),
	});
});
