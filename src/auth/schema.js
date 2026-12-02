import { allPermissions, permissionPresets } from './permissions.js';
import { isCanonicalIdentityEmail } from './rules.js';

// Cria e atualiza o esquema da base de autenticação e garante o proprietário, a empresa padrão e os vínculos protegidos.
// Roda dentro de uma transação aberta pelo chamador; em modo de recuperação nunca cria uma instalação nova.
// O recuo dos textos SQL abaixo faz parte do esquema gravado em sqlite_master: não reformatar.
export function initializeAuth({ db, mfa, recovery, recoveryError, configuredOwner, clock, owner, rotateBootstrap }) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS auth_owner (
      id INTEGER PRIMARY KEY CHECK(id = 1), email TEXT NOT NULL,
      salt TEXT, password_hash TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_setup (
      id INTEGER PRIMARY KEY CHECK(id = 1), token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_attempts (
      peer TEXT PRIMARY KEY, count INTEGER NOT NULL, first_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      salt TEXT, password_hash TEXT, global_role TEXT NOT NULL DEFAULT 'user',
      active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_memberships (
      workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
      name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
      PRIMARY KEY(workspace_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS auth_bundles (
      token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_connected (
      bundle_hash TEXT NOT NULL, user_id TEXT NOT NULL, session_hash TEXT NOT NULL,
      PRIMARY KEY(bundle_hash,user_id)
    );
    `);
    const membershipColumns = new Set(db.prepare('PRAGMA table_info(auth_memberships)').all().map(row => row.name));
    for (const [column, definition] of [['job_role', 'TEXT'], ['permissions', 'TEXT'], ['permission_revision', 'INTEGER NOT NULL DEFAULT 1'], ['protected_owner', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!membershipColumns.has(column)) db.exec(`ALTER TABLE auth_memberships ADD COLUMN ${column} ${definition}`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS auth_invitations (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
    job_role TEXT NOT NULL, permissions TEXT NOT NULL, token_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, accepted_at INTEGER, accepted_by TEXT,
    delivery_status TEXT NOT NULL DEFAULT 'not_sent', last_sent_at INTEGER, delivery_error TEXT, message_id TEXT
  ); CREATE INDEX IF NOT EXISTS auth_invitation_workspace ON auth_invitations(workspace_id,status);
  CREATE UNIQUE INDEX IF NOT EXISTS auth_invitation_token ON auth_invitations(token_hash);`);
    const sessionColumns = new Set(db.prepare('PRAGMA table_info(auth_sessions)').all().map(row => row.name));
    for (const [column, definition] of [['user_id', "TEXT NOT NULL DEFAULT 'owner'"], ['workspace_id', "TEXT NOT NULL DEFAULT 'default'"], ['bundle_hash', 'TEXT'], ['mfa_credential_id', 'TEXT'], ['mfa_verified_at', 'INTEGER']]) {
      if (!sessionColumns.has(column)) db.exec(`ALTER TABLE auth_sessions ADD COLUMN ${column} ${definition}`);
    }
    mfa.initialize();
    db.exec('CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id); CREATE INDEX IF NOT EXISTS auth_members_user ON auth_memberships(user_id,active);');
    let installationOwner = owner();
    if (!installationOwner) {
      if (recovery) throw new Error(recoveryError);
      const existingIdentityData = db.prepare(`
        SELECT 1 FROM auth_users UNION ALL SELECT 1 FROM auth_workspaces
        UNION ALL SELECT 1 FROM auth_memberships UNION ALL SELECT 1 FROM auth_sessions
        UNION ALL SELECT 1 FROM auth_invitations UNION ALL SELECT 1 FROM auth_setup
        UNION ALL SELECT 1 FROM auth_bundles UNION ALL SELECT 1 FROM auth_connected
        UNION ALL SELECT 1 FROM auth_attempts LIMIT 1
      `).get();
      if (existingIdentityData) throw new Error('O proprietário está ausente da base de autenticação existente. Restaure a base antes de iniciar.');
      db.prepare('INSERT INTO auth_owner (id,email,updated_at) VALUES (1,?,?)').run(configuredOwner(), clock());
      installationOwner = owner();
    }
    if (!isCanonicalIdentityEmail(installationOwner.email)) {
      throw new Error('O cadastro do proprietário está inválido. Restaure a base de autenticação antes de continuar.');
    }
    const conflictingOwner = db.prepare("SELECT 1 FROM auth_users WHERE (id='owner' AND email<>?) OR (id<>'owner' AND email=?)")
      .get(installationOwner.email, installationOwner.email);
    if (conflictingOwner) throw new Error('Os registros do proprietário estão inconsistentes. Restaure a base de autenticação antes de continuar.');
    db.prepare("INSERT OR IGNORE INTO auth_users VALUES ('owner',?,?,?,?,'owner',1,?,?)")
      .run(installationOwner.email, 'Administrador', installationOwner.salt ?? null, installationOwner.password_hash ?? null, installationOwner.updated_at, installationOwner.updated_at);
    db.prepare("INSERT OR IGNORE INTO auth_workspaces VALUES ('default','Minha empresa',?)").run(clock());
    db.prepare("INSERT OR IGNORE INTO auth_memberships (workspace_id,user_id,role,name,active,created_at) VALUES ('default','owner','admin','Administrador',1,?)").run(clock());
    // Fill only legacy NULL values. Explicit empty selections must remain denied after restart.
    db.prepare("UPDATE auth_memberships SET job_role=CASE WHEN role='admin' THEN 'administrador' ELSE 'atendente' END WHERE job_role IS NULL").run();
    for (const membership of db.prepare('SELECT workspace_id,user_id,role FROM auth_memberships WHERE permissions IS NULL').all()) {
      db.prepare('UPDATE auth_memberships SET permissions=? WHERE workspace_id=? AND user_id=?')
        .run(JSON.stringify(membership.role === 'admin' ? allPermissions : permissionPresets.atendente), membership.workspace_id, membership.user_id);
    }
    db.prepare("UPDATE auth_memberships SET protected_owner=1 WHERE workspace_id='default' AND user_id='owner'").run();
    // Protected company owners receive newly introduced capabilities; custom roles remain explicitly scoped.
    for(const membership of db.prepare('SELECT workspace_id,user_id,permissions FROM auth_memberships WHERE protected_owner=1').all()){const value=JSON.stringify(allPermissions);if(membership.permissions!==value)db.prepare('UPDATE auth_memberships SET permissions=?,permission_revision=permission_revision+1 WHERE workspace_id=? AND user_id=?').run(value,membership.workspace_id,membership.user_id);}
    if (recovery) return;
    if (!installationOwner.password_hash) rotateBootstrap();
    else db.prepare('DELETE FROM auth_setup').run();
}
