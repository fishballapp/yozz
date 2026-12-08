import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, applyPendingMigrations } from './apply-migrations.ts';

describe('D1 migrations and schema invariants', () => {
  beforeEach(async () => {
    await applyMigrations(env.DB);
    // The vault tables reference "user", so a vault row needs its user first.
    await env.DB.batch(
      ['user-1', 'user-2', 'user-3'].map(id =>
        env.DB.prepare(
          'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1000, 1000)',
        ).bind(id, id, `${id}@example.com`),
      ),
    );
  });

  it('vault_record has exactly the specified columns: revision, and no device id', async () => {
    const info = await env.DB.prepare('PRAGMA table_info(vault_record)').all<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
      pk: number;
    }>();

    const columns = info.results.map((col: { name: string }) => col.name);
    expect(columns).toEqual(['user_id', 'id', 'type', 'ciphertext', 'updated_at', 'revision']);

    expect(info.results.find(col => col.name === 'revision')?.notnull).toBe(0);
    expect(columns).not.toContain('device_id');
    expect(columns).not.toContain('deviceId');
  });

  it('vault_file keys a file by its user and goes with them', async () => {
    const info = await env.DB.prepare('PRAGMA table_info(vault_file)').all<{
      name: string;
      pk: number;
    }>();
    expect(info.results.map(col => col.name)).toEqual(['user_id', 'file_id', 'size', 'created_at']);
    expect(info.results.filter(col => col.pk > 0).map(col => col.name)).toEqual([
      'user_id',
      'file_id',
    ]);

    await env.DB.prepare(
      'INSERT INTO vault_file (user_id, file_id, size, created_at) VALUES (?, ?, 1, 1000)',
    )
      .bind('user-1', 'file-1')
      .run();
    await env.DB.prepare('DELETE FROM "user" WHERE id = ?').bind('user-1').run();

    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM vault_file').first<{
      n: number;
    }>();
    expect(left?.n).toBe(0);
  });

  it('vault_account has the EXACT six columns specified', async () => {
    const info = await env.DB.prepare('PRAGMA table_info(vault_account)').all<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
      pk: number;
    }>();

    const columns = info.results.map((col: { name: string }) => col.name);
    expect(columns).toEqual([
      'user_id',
      'unlock_mode',
      'password_wrapped_dek',
      'created_at',
      'updated_at',
      'unlock_version',
    ]);
    expect(info.results.find(col => col.name === 'unlock_version')?.dflt_value).toBe('1');
  });

  it('vault_passkey_wrap has the EXACT five columns specified', async () => {
    const info = await env.DB.prepare('PRAGMA table_info(vault_passkey_wrap)').all<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
      pk: number;
    }>();

    const columns = info.results.map((col: { name: string }) => col.name);
    expect(columns).toEqual(['user_id', 'passkey_id', 'wrapped_dek', 'created_at', 'updated_at']);
  });

  it('vault_cli_key has the EXACT columns specified, and no token in the clear', async () => {
    const info = await env.DB.prepare('PRAGMA table_info(vault_cli_key)').all<{
      name: string;
      notnull: number;
      pk: number;
    }>();

    expect(info.results.map(({ name, notnull, pk }) => ({ name, notnull, pk }))).toEqual([
      { name: 'id', notnull: 0, pk: 1 },
      { name: 'user_id', notnull: 1, pk: 0 },
      { name: 'name', notnull: 1, pk: 0 },
      { name: 'public_key', notnull: 1, pk: 0 },
      { name: 'ephemeral_public_key', notnull: 1, pk: 0 },
      { name: 'wrapped_dek', notnull: 1, pk: 0 },
      { name: 'token_hash', notnull: 1, pk: 0 },
      { name: 'created_at', notnull: 1, pk: 0 },
      { name: 'last_used_at', notnull: 0, pk: 0 },
    ]);
  });

  it('device_pairing has the exact columns, CHECK constraints, cleanup_at index, and user FK cascade', async () => {
    const info = await env.DB.prepare('PRAGMA table_info(device_pairing)').all<{
      name: string;
      notnull: number;
      pk: number;
    }>();
    expect(info.results.map(({ name, notnull, pk }) => ({ name, notnull, pk }))).toEqual([
      { name: 'id', notnull: 0, pk: 1 },
      { name: 'direction', notnull: 1, pk: 0 },
      { name: 'status', notnull: 1, pk: 0 },
      { name: 'user_id', notnull: 0, pk: 0 },
      { name: 'approver_session_id', notnull: 0, pk: 0 },
      { name: 'approver_session_created_at', notnull: 0, pk: 0 },
      { name: 'expected_vault_mode', notnull: 0, pk: 0 },
      { name: 'expected_vault_created_at', notnull: 0, pk: 0 },
      { name: 'expected_vault_updated_at', notnull: 0, pk: 0 },
      { name: 'expected_vault_unlock_version', notnull: 0, pk: 0 },
      { name: 'device_public_key', notnull: 0, pk: 0 },
      { name: 'poll_token_hash', notnull: 0, pk: 0 },
      { name: 'ephemeral_public_key', notnull: 0, pk: 0 },
      { name: 'wrapped_dek', notnull: 0, pk: 0 },
      { name: 'created_at', notnull: 1, pk: 0 },
      { name: 'expires_at', notnull: 1, pk: 0 },
      { name: 'redeem_expires_at', notnull: 0, pk: 0 },
      { name: 'cleanup_at', notnull: 1, pk: 0 },
    ]);

    // Verify cleanup query uses the `device_pairing_cleanup_at` index instead of a full table scan.
    const plan = await env.DB.prepare(
      'EXPLAIN QUERY PLAN SELECT id FROM device_pairing WHERE cleanup_at <= ? LIMIT 50',
    )
      .bind(2000)
      .all<{ detail: string }>();
    expect(plan.results.map(r => r.detail).join(' ')).toContain('device_pairing_cleanup_at');

    // Direction B cannot be awaiting_peer
    await expect(
      env.DB.prepare(
        `INSERT INTO device_pairing (id, direction, status, created_at, expires_at, cleanup_at)
         VALUES ('bad-1', 'from-new-device', 'awaiting_peer', 1000, 2000, 2000)`,
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // Direction A requires user_id & approver_session_id
    await expect(
      env.DB.prepare(
        `INSERT INTO device_pairing (id, direction, status, created_at, expires_at, cleanup_at)
         VALUES ('bad-2', 'from-unlocked', 'awaiting_peer', 1000, 2000, 2000)`,
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // awaiting_peer forbids device_public_key
    await expect(
      env.DB.prepare(
        `INSERT INTO device_pairing (id, direction, status, user_id, approver_session_id, device_public_key, created_at, expires_at, cleanup_at)
         VALUES ('bad-3', 'from-unlocked', 'awaiting_peer', 'user-1', 'sess-1', 'pub', 1000, 2000, 2000)`,
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // approved requires all approval fields
    await expect(
      env.DB.prepare(
        `INSERT INTO device_pairing (id, direction, status, user_id, approver_session_id, device_public_key, poll_token_hash, created_at, expires_at, cleanup_at)
         VALUES ('bad-4', 'from-unlocked', 'approved', 'user-1', 'sess-1', 'pub', 'hash', 1000, 2000, 2000)`,
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // Direction B claimed forbids user_id
    await expect(
      env.DB.prepare(
        `INSERT INTO device_pairing (id, direction, status, user_id, approver_session_id, device_public_key, poll_token_hash, created_at, expires_at, cleanup_at)
         VALUES ('bad-5', 'from-new-device', 'claimed', 'user-1', 'sess-1', 'pub', 'hash', 1000, 2000, 2000)`,
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // Unknown user_id fails FK
    await expect(
      env.DB.prepare(
        `INSERT INTO device_pairing (id, direction, status, user_id, approver_session_id, created_at, expires_at, cleanup_at)
         VALUES ('bad-fk', 'from-unlocked', 'awaiting_peer', 'ghost', 'sess-1', 1000, 2000, 2000)`,
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY/);

    // Deleting user cascades to device_pairing
    await env.DB.prepare(
      `INSERT INTO device_pairing (id, direction, status, user_id, approver_session_id, created_at, expires_at, cleanup_at)
       VALUES ('good-a', 'from-unlocked', 'awaiting_peer', 'user-1', 'sess-1', 1000, 2000, 2000)`,
    ).run();
    await env.DB.prepare('DELETE FROM "user" WHERE id = ?').bind('user-1').run();
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM device_pairing').first<{
      n: number;
    }>();
    expect(left?.n).toBe(0);
  });

  it('enforces row check: password mode requires non-null password_wrapped_dek', async () => {
    await expect(
      env.DB.prepare(
        'INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
        .bind('user-1', 'password', null, 1000, 1000)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    const inserted = await env.DB.prepare(
      'INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind('user-1', 'password', 'wrapped-dek-value', 1000, 1000)
      .run();
    expect(inserted.meta.changes).toBe(1);
  });

  it('enforces row check: passkey mode requires null password_wrapped_dek', async () => {
    await expect(
      env.DB.prepare(
        'INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
        .bind('user-2', 'passkey', 'should-be-null', 1000, 1000)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    const inserted = await env.DB.prepare(
      'INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind('user-2', 'passkey', null, 1000, 1000)
      .run();
    expect(inserted.meta.changes).toBe(1);
  });

  it('enforces row check: invalid unlock_mode is rejected', async () => {
    await expect(
      env.DB.prepare(
        'INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
        .bind('user-3', 'oauth', 'token', 1000, 1000)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it('enforces uniqueness on vault_passkey_wrap (user_id, passkey_id)', async () => {
    await env.DB.prepare(
      'INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind('user-1', 'pk-1', 'wrap-1', 1000, 1000)
      .run();

    await expect(
      env.DB.prepare(
        'INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
        .bind('user-1', 'pk-1', 'wrap-2', 1001, 1001)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/);
  });

  it('immutable email trigger aborts any email update on user table', async () => {
    await env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind('user-immutable', 'Test', 'initial@example.com', 1, 1000, 1000)
      .run();

    await expect(
      env.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
        .bind('changed@example.com', 'user-immutable')
        .run(),
    ).rejects.toThrow(/user email is immutable/);

    const updated = await env.DB.prepare('UPDATE "user" SET email = ?, name = ? WHERE id = ?')
      .bind('initial@example.com', 'New Name', 'user-immutable')
      .run();
    expect(updated.meta.changes).toBe(1);
  });

  it('enforces foreign keys, so a write for a user that is gone is refused', async () => {
    expect(await env.DB.prepare('PRAGMA foreign_keys').first('foreign_keys')).toBe(1);

    await expect(
      env.DB.prepare(
        `INSERT INTO vault_record (user_id, id, type, ciphertext, updated_at, revision)
         VALUES ('ghost', 'rec', 'draft', 'Y2lwaGVy', 1000, 1)`,
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      env.DB.prepare(
        `INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at)
         VALUES ('ghost', 'pk', 'wrap', 1000, 1000)`,
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      env.DB.prepare(
        `INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at)
         VALUES ('ghost', 'password', 'wrap', 1000, 1000)`,
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      env.DB.prepare(
        `INSERT INTO vault_cli_key (id, user_id, name, public_key, ephemeral_public_key, wrapped_dek, token_hash, created_at)
         VALUES ('key', 'ghost', 'box', 'pub', 'eph', 'wrap', 'hash', 1000)`,
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it('deleting the user alone deletes their vault', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at)
         VALUES ('user-1', 'password', 'wrap', 1000, 1000)`,
      ),
      env.DB.prepare(
        `INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at)
         VALUES ('user-1', 'pk', 'wrap', 1000, 1000)`,
      ),
      env.DB.prepare(
        `INSERT INTO vault_record (user_id, id, type, ciphertext, updated_at, revision)
         VALUES ('user-1', 'rec', 'draft', 'Y2lwaGVy', 1000, 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO vault_cli_key (id, user_id, name, public_key, ephemeral_public_key, wrapped_dek, token_hash, created_at)
         VALUES ('key', 'user-1', 'box', 'pub', 'eph', 'wrap', 'hash', 1000)`,
      ),
    ]);

    await env.DB.prepare('DELETE FROM "user" WHERE id = ?').bind('user-1').run();

    for (const table of ['vault_account', 'vault_passkey_wrap', 'vault_record', 'vault_cli_key']) {
      expect((await env.DB.prepare(`SELECT * FROM ${table}`).all()).results, table).toEqual([]);
    }
  });

  it('carries every existing vault row over the rebuild, and drops the ones whose user is gone', async () => {
    await applyMigrations(env.DB, { through: 6 });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES ('kept', 'kept', 'kept@example.com', 1, 1000, 1000)`,
      ),
      ...['kept', 'orphan'].flatMap(userId => [
        env.DB.prepare(
          `INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at)
           VALUES (?, 'password', 'wrap', 1000, 2000)`,
        ).bind(userId),
        env.DB.prepare(
          `INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at)
           VALUES (?, 'pk', 'wrap', 1000, 2000)`,
        ).bind(userId),
        env.DB.prepare(
          `INSERT INTO vault_record (user_id, id, type, ciphertext, updated_at, revision)
           VALUES (?, 'rec', 'draft', 'Y2lwaGVy', 2000, 7)`,
        ).bind(userId),
        env.DB.prepare(
          `INSERT INTO vault_record (user_id, id, type, ciphertext, updated_at, revision)
           VALUES (?, 'old', 'draft', 'b2xk', 1000, NULL)`,
        ).bind(userId),
      ]),
    ]);

    await applyPendingMigrations(env.DB);

    const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;
    expect(await rows('SELECT * FROM vault_account')).toEqual([
      {
        user_id: 'kept',
        unlock_mode: 'password',
        password_wrapped_dek: 'wrap',
        created_at: 1000,
        updated_at: 2000,
        unlock_version: 1,
      },
    ]);
    expect(await rows('SELECT * FROM vault_passkey_wrap')).toEqual([
      {
        user_id: 'kept',
        passkey_id: 'pk',
        wrapped_dek: 'wrap',
        created_at: 1000,
        updated_at: 2000,
      },
    ]);
    expect(await rows('SELECT * FROM vault_record ORDER BY id')).toEqual([
      {
        user_id: 'kept',
        id: 'old',
        type: 'draft',
        ciphertext: 'b2xk',
        updated_at: 1000,
        revision: null,
      },
      {
        user_id: 'kept',
        id: 'rec',
        type: 'draft',
        ciphertext: 'Y2lwaGVy',
        updated_at: 2000,
        revision: 7,
      },
    ]);
    expect(
      await rows(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'vault_record_user_type_id'",
      ),
    ).toHaveLength(1);
  });
});
