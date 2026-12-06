import {
	authFlowTestSuite,
	caseInsensitiveTestSuite,
	joinsTestSuite,
	normalTestSuite,
	testAdapter,
	transactionsTestSuite,
	uuidTestSuite,
} from '@better-auth/test-utils/adapter';
import type { ChildProcess } from 'child_process';
import { execSync, spawn } from 'child_process';
import { organization } from 'better-auth/plugins/organization';
import { RecordId, Surreal } from 'surrealdb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { surrealAdapter } from './index';

const SURREAL_URL = process.env.SURREAL_URL ?? 'ws://127.0.0.1:4321';
// Each run gets its own namespace, removed in onFinish, so no run sees
// the rows or definitions of another.
const SURREAL_NS = `run_${Date.now()}`;
const SURREAL_DB = 'test';

async function waitForReady(url: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const probe = new Surreal();
			await probe.connect(url);
			await probe.close();
			return;
		} catch {
			await new Promise<void>((r) => setTimeout(r, 100));
		}
	}
	throw new Error(
		`SurrealDB server did not become ready within ${timeoutMs}ms`,
	);
}

let server: ChildProcess | null = null;
if (!process.env.SURREAL_URL) {
	server = spawn(
		'surreal',
		[
			'start',
			'memory',
			'--bind',
			'127.0.0.1:4321',
			'--unauthenticated',
			'--no-banner',
		],
		{ stdio: 'ignore', detached: false },
	);
}

await waitForReady(SURREAL_URL);

async function authenticate(s: Surreal): Promise<void> {
	if (process.env.SURREAL_USER && process.env.SURREAL_PASS) {
		await s.signin({
			username: process.env.SURREAL_USER,
			password: process.env.SURREAL_PASS,
		});
	}
}

const db = new Surreal();
await db.connect(SURREAL_URL);
await authenticate(db);
await db.use({ namespace: SURREAL_NS, database: SURREAL_DB });
const { version } = await db.version();
const serverMajor = Number(/(\d+)\./.exec(version)?.[1]);

describe('SurrealDB Adapter', () => {
	describe('schema helper functions', () => {
		const fnDb = new Surreal();

		const orgId = 'org_alpha';
		const org2Id = 'org_beta';
		const userAlice = 'user_alice';
		const userBob = 'user_bob';
		const userCarol = 'user_carol';
		const teamId = 'team_red';
		const team2Id = 'team_blue';

		beforeAll(async () => {
			await fnDb.connect(SURREAL_URL);
			await authenticate(fnDb);
			await fnDb.use({ namespace: SURREAL_NS, database: 'fn_test' });

			const orgPlugin = organization({
				teams: { enabled: true },
				dynamicAccessControl: { enabled: true },
				// biome-ignore lint/suspicious/noExplicitAny: test-only cast
			} as any);
			// biome-ignore lint/suspicious/noExplicitAny: minimal options for schema discovery
			const fakeOptions = { plugins: [orgPlugin] } as any;

			const adapter = surrealAdapter({ db: fnDb });
			// biome-ignore lint/suspicious/noExplicitAny: createSchema not in public types
			const schema = (await (adapter(fakeOptions) as any).createSchema?.(
				null,
				'schema.surql',
			)) as { code: string } | undefined;

			if (schema?.code) {
				await fnDb.query(schema.code);
			}

			expect(schema?.code).toContain('fn::auth::organization::member_of');
			expect(schema?.code).toContain('fn::auth::organization::get_role');
			expect(schema?.code).toContain('fn::auth::organization::has_role');
			expect(schema?.code).toContain('fn::auth::organization::members');
			expect(schema?.code).toContain('fn::auth::organization::teams');
			expect(schema?.code).toContain(
				'fn::auth::organization::has_permission',
			);
			expect(schema?.code).toContain('fn::auth::team::member_of');
			expect(schema?.code).toContain('fn::auth::team::members');
			expect(schema?.code).toContain('DEFINE TABLE IF NOT EXISTS member');
			expect(schema?.code).toContain('DEFINE TABLE IF NOT EXISTS team');
			expect(schema?.code).toContain('DEFINE TABLE IF NOT EXISTS teamMember');
			// Tables carry a COMMENT and default to SCHEMAFULL.
			expect(schema?.code).toContain('SCHEMAFULL COMMENT');
			// A required string field stays typed; better-auth marks role required.
			expect(schema?.code).toMatch(
				/DEFINE FIELD IF NOT EXISTS role ON TABLE member TYPE string( MIGRATE EXISTING ROWS AS role_default USING "member")?;/,
			);
			// index: true fields get a non-unique index (member.userId references user).
			expect(schema?.code).toMatch(
				/DEFINE INDEX IF NOT EXISTS idx_member_userId ON TABLE member FIELDS userId;/,
			);

			// Insert organizationRole permission rows so has_permission resolves.
			await fnDb.query(
				`INSERT INTO organizationRole { id: $id, organizationId: $oid, role: $role, permission: $perm, createdAt: time::now() }`,
				{
					id: new RecordId('organizationRole', 'orole_admin'),
					oid: orgId,
					role: 'admin',
					perm: '{"project":["create","read"]}',
				},
			);

			for (const [id, name, slug] of [
				[orgId, 'Alpha Corp', 'alpha'],
				[org2Id, 'Beta LLC', 'beta'],
			] as const) {
				await fnDb.query(
					`INSERT INTO organization { id: $id, name: $name, slug: $slug, createdAt: time::now() }`,
					{ id: new RecordId('organization', id), name, slug },
				);
			}

			for (const [mid, userId, organizationId, role] of [
				['mem_1', userAlice, orgId, 'owner'],
				['mem_2', userBob, orgId, 'admin'],
				['mem_3', userCarol, orgId, 'member'],
				['mem_4', userAlice, org2Id, 'member'],
			] as const) {
				await fnDb.query(
					`INSERT INTO member { id: $id, userId: $userId, organizationId: $oid, role: $role, createdAt: time::now() }`,
					{
						id: new RecordId('member', mid),
						userId,
						oid: organizationId,
						role,
					},
				);
			}

			for (const [tid, name] of [
				[teamId, 'Red Team'],
				[team2Id, 'Blue Team'],
			] as const) {
				await fnDb.query(
					`INSERT INTO team { id: $id, name: $name, organizationId: $oid, memberCount: 0, createdAt: time::now() }`,
					{ id: new RecordId('team', tid), name, oid: orgId },
				);
			}

			for (const [tmid, userId, tid] of [
				['tm_1', userAlice, teamId],
				['tm_2', userBob, teamId],
				['tm_3', userCarol, team2Id],
			] as const) {
				await fnDb.query(
					`INSERT INTO teamMember { id: $id, userId: $userId, teamId: $tid, createdAt: time::now() }`,
					{ id: new RecordId('teamMember', tmid), userId, tid },
				);
			}
		}, 30_000);

		afterAll(async () => {
			await fnDb.close();
		});


		describe('fn::auth::organization::member_of', () => {
			it('returns true when user is a member', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::member_of($u, $o)',
					{ u: userAlice, o: orgId },
				);
				expect(r).toBe(true);
			});

			it('returns false when user is not a member of that org', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::member_of($u, $o)',
					{ u: userBob, o: org2Id },
				);
				expect(r).toBe(false);
			});

			it('returns false for unknown user', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::member_of($u, $o)',
					{ u: 'nobody', o: orgId },
				);
				expect(r).toBe(false);
			});
		});


		describe('fn::auth::organization::get_role', () => {
			it('returns the correct role for each member', async () => {
				for (const [userId, oid, expected] of [
					[userAlice, orgId, 'owner'],
					[userBob, orgId, 'admin'],
					[userCarol, orgId, 'member'],
					[userAlice, org2Id, 'member'],
				] as const) {
					const [role] = await fnDb.query<[string]>(
						'RETURN fn::auth::organization::get_role($u, $o)',
						{ u: userId, o: oid },
					);
					expect(role).toBe(expected);
				}
			});

			it('returns null/none when user is not a member', async () => {
				const [role] = await fnDb.query<[null | undefined]>(
					'RETURN fn::auth::organization::get_role($u, $o)',
					{ u: userCarol, o: org2Id },
				);
				expect(role == null).toBe(true);
			});
		});


		describe('fn::auth::organization::has_role', () => {
			it('owner satisfies has_role("owner")', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_role($u, $o, $m)',
					{ u: userAlice, o: orgId, m: 'owner' },
				);
				expect(r).toBe(true);
			});

			it('owner satisfies has_role("admin"): senior covers junior', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_role($u, $o, $m)',
					{ u: userAlice, o: orgId, m: 'admin' },
				);
				expect(r).toBe(true);
			});

			it('admin does NOT satisfy has_role("owner")', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_role($u, $o, $m)',
					{ u: userBob, o: orgId, m: 'owner' },
				);
				expect(r).toBe(false);
			});

			it('member does NOT satisfy has_role("admin")', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_role($u, $o, $m)',
					{ u: userCarol, o: orgId, m: 'admin' },
				);
				expect(r).toBe(false);
			});

			it('non-member returns false for every role level', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_role($u, $o, $m)',
					{ u: userCarol, o: org2Id, m: 'member' },
				);
				expect(r).toBe(false);
			});
		});

		// Use array::len() in SurrealQL to avoid JS destructuring inconsistencies
		// when SurrealDB returns a single record vs an array.

		describe('fn::auth::organization::members', () => {
			it('returns 3 member records for org_alpha', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::organization::members($o))',
					{ o: orgId },
				);
				expect(n).toBe(3);
			});

			it('returns 1 member record for org_beta', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::organization::members($o))',
					{ o: org2Id },
				);
				expect(n).toBe(1);
			});

			it('returns 0 for unknown org', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::organization::members($o))',
					{ o: 'org_unknown' },
				);
				expect(n).toBe(0);
			});
		});


		describe('fn::auth::organization::teams', () => {
			it('returns 2 team records for org_alpha', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::organization::teams($o))',
					{ o: orgId },
				);
				expect(n).toBe(2);
			});

			it('returns 0 when org has no teams', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::organization::teams($o))',
					{ o: org2Id },
				);
				expect(n).toBe(0);
			});
		});


		describe('fn::auth::team::member_of', () => {
			it('returns true when user is in the team', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::team::member_of($u, $t)',
					{ u: userAlice, t: teamId },
				);
				expect(r).toBe(true);
			});

			it('returns false when user is not in that team', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::team::member_of($u, $t)',
					{ u: userCarol, t: teamId },
				);
				expect(r).toBe(false);
			});

			it('returns false for unknown user', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::team::member_of($u, $t)',
					{ u: 'nobody', t: teamId },
				);
				expect(r).toBe(false);
			});
		});


		describe('fn::auth::team::members', () => {
			it('returns 2 teamMember records for red team', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::team::members($t))',
					{ t: teamId },
				);
				expect(n).toBe(2);
			});

			it('returns 1 teamMember record for blue team', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::team::members($t))',
					{ t: team2Id },
				);
				expect(n).toBe(1);
			});

			it('returns empty array for unknown team', async () => {
				const [n] = await fnDb.query<[number]>(
					'RETURN array::len(fn::auth::team::members($t))',
					{ t: 'team_unknown' },
				);
				expect(n).toBe(0);
			});
		});


		describe('fn::auth::organization::has_permission', () => {
			it('grants an action the role is permitted', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_permission($u, $o, $res, $act)',
					{ u: userBob, o: orgId, res: 'project', act: 'create' },
				);
				expect(r).toBe(true);
			});

			it('denies an action not in the permission set', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_permission($u, $o, $res, $act)',
					{ u: userBob, o: orgId, res: 'project', act: 'delete' },
				);
				expect(r).toBe(false);
			});

			it('denies a role with no organizationRole row', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_permission($u, $o, $res, $act)',
					{ u: userCarol, o: orgId, res: 'project', act: 'create' },
				);
				expect(r).toBe(false);
			});

			it('denies a non-member', async () => {
				const [r] = await fnDb.query<[boolean]>(
					'RETURN fn::auth::organization::has_permission($u, $o, $res, $act)',
					{ u: 'nobody', o: orgId, res: 'project', act: 'create' },
				);
				expect(r).toBe(false);
			});
		});
	});

	describe('build output', () => {
		it('uses the app surrealdb so record ids stay distinct', async () => {
			execSync('bun run build', { stdio: 'ignore' });
			const built = await import('../dist/index.js');
			const appDb = new Surreal();
			await appDb.connect(SURREAL_URL);
			await authenticate(appDb);
			await appDb.use({ namespace: SURREAL_NS, database: 'build_test' });
			// biome-ignore lint/suspicious/noExplicitAny: minimal options
			const adapter = built.surrealAdapter({ db: appDb })({} as any);
			const ids = [];
			for (const identifier of ['a', 'b']) {
				const row = await adapter.create<{ id: string }>({
					model: 'verification',
					data: {
						identifier,
						value: 'state',
						expiresAt: new Date(Date.now() + 60_000),
					},
				});
				ids.push(row.id);
			}
			await appDb.close();
			expect(ids[0]).not.toEqual(ids[1]);
			expect(ids.every((id) => typeof id === 'string')).toBe(true);
		}, 60_000);
	});

	describe('atomic methods', () => {
		// biome-ignore lint/suspicious/noExplicitAny: minimal options
		const options = { rateLimit: { storage: 'database' } } as any;
		const conns: Surreal[] = [];
		const adapters: ReturnType<ReturnType<typeof surrealAdapter>>[] = [];

		beforeAll(async () => {
			for (let i = 0; i < 8; i++) {
				const conn = new Surreal();
				await conn.connect(SURREAL_URL);
				await authenticate(conn);
				await conn.use({ namespace: SURREAL_NS, database: 'atomic' });
				conns.push(conn);
				adapters.push(surrealAdapter({ db: conn })(options));
			}
			const schema = await adapters[0].createSchema?.(options, undefined);
			if (schema) await conns[0].query(schema.code);
		});

		afterAll(async () => {
			await Promise.all(conns.map((c) => c.close()));
		});

		const verification = (identifier: string) =>
			adapters[0].create<{
				id: string;
				identifier: string;
				value: string;
				expiresAt: Date;
			}>({
				model: 'verification',
				data: {
					identifier,
					value: 'v',
					expiresAt: new Date(Date.now() + 60_000),
				},
			});

		it('consumeOne deletes one row of a non-unique match', async () => {
			await verification('shared');
			await verification('shared');
			const where = [{ field: 'identifier', value: 'shared' }];
			const first = await adapters[0].consumeOne<{ identifier: string }>({
				model: 'verification',
				where,
			});
			expect(first?.identifier).toBe('shared');
			expect(
				await adapters[0].count({ model: 'verification', where }),
			).toBe(1);
			expect(
				await adapters[0].consumeOne({ model: 'verification', where }),
			).not.toBeNull();
			expect(
				await adapters[0].consumeOne({ model: 'verification', where }),
			).toBeNull();
		});

		it('consumeOne gives a row to exactly one concurrent caller', async () => {
			const row = await verification('race');
			const results = await Promise.all(
				adapters.map((a) =>
					a.consumeOne({
						model: 'verification',
						where: [{ field: 'id', value: row.id }],
					}),
				),
			);
			expect(results.filter((r) => r !== null)).toHaveLength(1);
		});

		const rateLimit = (key: string) =>
			adapters[0].create({
				model: 'rateLimit',
				data: { key, count: 0, lastRequest: 1 },
			});

		it('incrementOne applies deltas and set while the guard holds', async () => {
			await rateLimit('guarded');
			const where = [
				{ field: 'key', value: 'guarded' },
				{ field: 'count', operator: 'lt' as const, value: 2 },
			];
			for (const expected of [1, 2]) {
				const row = await adapters[0].incrementOne<{
					count: number;
					lastRequest: number;
				}>({
					model: 'rateLimit',
					where,
					increment: { count: 1 },
					set: { lastRequest: expected * 10 },
				});
				expect(row?.count).toBe(expected);
				expect(row?.lastRequest).toBe(expected * 10);
			}
			expect(
				await adapters[0].incrementOne({
					model: 'rateLimit',
					where,
					increment: { count: 1 },
				}),
			).toBeNull();
		});

		it('incrementOne loses no concurrent increments', async () => {
			await rateLimit('counter');
			const where = [{ field: 'key', value: 'counter' }];
			await Promise.all(
				adapters.flatMap((a) =>
					Array.from({ length: 20 }, () =>
						a.incrementOne({
							model: 'rateLimit',
							where,
							increment: { count: 1 },
						}),
					),
				),
			);
			const row = await adapters[0].findOne<{ count: number }>({
				model: 'rateLimit',
				where,
			});
			expect(row?.count).toBe(160);
		});

		it('consumeOne consumes nothing with an empty where', async () => {
			await verification('kept');
			const count = () => adapters[0].count({ model: 'verification' });
			const before = await count();
			expect(
				await adapters[0].consumeOne({
					model: 'verification',
					where: [],
				}),
			).toBeNull();
			expect(await count()).toBe(before);
		});

		it('incrementOne changes nothing with an empty where', async () => {
			await rateLimit('untouched');
			const rows = () =>
				adapters[0].findMany<{ key: string; count: number }>({
					model: 'rateLimit',
					sortBy: { field: 'key', direction: 'asc' },
				});
			const before = await rows();
			expect(before).toContainEqual(
				expect.objectContaining({ key: 'untouched', count: 0 }),
			);
			expect(
				await adapters[0].incrementOne({
					model: 'rateLimit',
					where: [],
					increment: { count: 1 },
				}),
			).toBeNull();
			expect(await rows()).toEqual(before);
		});
	});

	describe('schema generation', () => {
		// biome-ignore lint/suspicious/noExplicitAny: minimal options for schema discovery
		const fakeOptions = { plugins: [] } as any;

		async function generate(
			cfg: Parameters<typeof surrealAdapter>[0],
		): Promise<string> {
			const adapter = surrealAdapter(cfg);
			// biome-ignore lint/suspicious/noExplicitAny: createSchema not in public types
			const schema = (await (adapter(fakeOptions) as any).createSchema?.(
				null,
				undefined,
			)) as { code: string } | undefined;
			return schema?.code ?? '';
		}

		it('types optional fields as option<T | null> instead of any', async () => {
			const code = await generate({ db });
			// user.image and user.name: name is required, image is optional string.
			expect(code).toContain(
				'DEFINE FIELD IF NOT EXISTS image ON TABLE user TYPE option<string | null>;',
			);
			// session.expiresAt is a required date.
			expect(code).toContain(
				'DEFINE FIELD IF NOT EXISTS expiresAt ON TABLE session TYPE datetime;',
			);
			expect(code).not.toContain('TYPE any;');
		});

		it('emits SCHEMALESS tables when schemaMode is schemaless', async () => {
			const code = await generate({ db, schemaMode: 'schemaless' });
			expect(code).toContain('SCHEMALESS COMMENT');
			expect(code).not.toContain('SCHEMAFULL');
			// Known fields are still typed and indexed under schemaless.
			expect(code).toContain('DEFINE FIELD IF NOT EXISTS');
		});

		it('defaults to SCHEMAFULL tables', async () => {
			const code = await generate({ db });
			expect(code).toContain('SCHEMAFULL COMMENT');
			expect(code).not.toContain('SCHEMALESS');
		});

		it('backfills new required fields on populated tables', async () => {
			const upgradeDb = new Surreal();
			await upgradeDb.connect(SURREAL_URL);
			await authenticate(upgradeDb);
			await upgradeDb.use({ namespace: SURREAL_NS, database: 'upgrade' });
			await upgradeDb.query(
				`DEFINE TABLE team SCHEMAFULL;
				DEFINE FIELD name ON TABLE team TYPE string;
				DEFINE FIELD organizationId ON TABLE team TYPE string;
				DEFINE FIELD createdAt ON TABLE team TYPE datetime;
				CREATE team:old SET name = 'Old', organizationId = 'org', createdAt = time::now();`,
			);
			const orgPlugin = organization({ teams: { enabled: true } });
			// biome-ignore lint/suspicious/noExplicitAny: minimal options
			const options = { plugins: [orgPlugin] } as any;
			const schema = await surrealAdapter({ db: upgradeDb })(
				options,
			).createSchema?.(options, undefined);
			await upgradeDb.query(schema?.code ?? '');
			const [memberCount] = await upgradeDb.query<[number[]]>(
				'SELECT VALUE memberCount FROM team:old',
			);
			await upgradeDb.close();
			expect(memberCount).toEqual([0]);
		});

		it('backfills with MIGRATE EXISTING ROWS on SurrealDB 4+ and UPDATE before', async () => {
			const code = await generate({ db });
			expect(code.includes('MIGRATE EXISTING ROWS')).toBe(
				serverMajor >= 4,
			);
			expect(
				code.includes(
					'UPDATE user SET emailVerified = false WHERE emailVerified IS NONE;',
				),
			).toBe(serverMajor < 4);
		});

		it('targets surrealVersion without asking the server', async () => {
			const offline = new Surreal();
			const v3 = await generate({ db: offline, surrealVersion: 3 });
			expect(v3).toContain(
				'UPDATE user SET emailVerified = false WHERE emailVerified IS NONE;',
			);
			expect(v3).not.toContain('MIGRATE EXISTING ROWS');
			const v4 = await generate({ db: offline, surrealVersion: 4 });
			expect(v4).toContain('MIGRATE EXISTING ROWS');
			expect(v4).not.toContain('IS NONE;');
		});

		it('refuses to generate without a readable server version', async () => {
			await expect(generate({ db: new Surreal() })).rejects.toThrow(
				'cannot read the server version',
			);
			const stub = {
				version: async () => ({ version: 'custom' }),
				// biome-ignore lint/suspicious/noExplicitAny: stub db
			} as any;
			await expect(generate({ db: stub })).rejects.toThrow(
				'cannot read a SurrealDB major version from "custom"',
			);
		});
	});
});


const { execute } = await testAdapter({
	adapter: async (_options) => surrealAdapter({ db }),
	runMigrations: async (options) => {
		// Drop existing table definitions so each migration applies a clean
		// schema that matches the current better-auth options. Suites mutate
		// options between runs, and SCHEMAFULL definitions persist otherwise.
		const info =
			await db.query<[{ tables: Record<string, unknown> }]>(
				'INFO FOR DB',
			);
		const tables = Object.keys(info?.[0]?.tables ?? {});
		for (const table of tables) {
			await db.query(`REMOVE TABLE IF EXISTS \`${table}\``);
		}
		// Apply the adapter's own generated SCHEMAFULL schema so every suite
		// runs against the real DDL, not an implicit schemaless database.
		const instance = surrealAdapter({ db })(options);
		// biome-ignore lint/suspicious/noExplicitAny: createSchema not in public types
		const schema = (await (instance as any).createSchema?.(
			null,
			undefined,
		)) as { code: string } | undefined;
		if (schema?.code) {
			await db.query(schema.code);
		}
	},
	tests: [
		normalTestSuite(),
		uuidTestSuite(),
		transactionsTestSuite(),
		joinsTestSuite(),
		caseInsensitiveTestSuite(),
		authFlowTestSuite(),
	],
	onFinish: async () => {
		await db.query(`REMOVE NAMESPACE IF EXISTS ${SURREAL_NS}`);
		await db.close();
		server?.kill('SIGTERM');
	},
});

execute();
