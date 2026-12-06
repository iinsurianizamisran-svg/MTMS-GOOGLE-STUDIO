import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_FACILITY_SETTINGS,
  DEFAULT_SOP_CONFIG,
} from '../src/constants/sopDefaults.ts';
import type {
  AccountRequestType,
  AuthSession,
  ClinicalUserRole,
  StaffAccountRequest,
  StaffUser,
} from '../src/types/auth.ts';
import { CLINICAL_USER_ROLES } from '../src/types/auth.ts';
import type { MtmsDatabase } from '../src/types/index.ts';
import type { PsychotropicLedgerEntry } from '../src/types/ledger.ts';
import { recalculateLedgerBalances } from '../src/services/ledgerService.ts';
import {
  evaluatePasswordPolicy,
  getRegistrationFieldSpec,
  validateUsernameFormat,
} from '../src/utils/passwordPolicy.ts';
import {
  getAdminPasscodeFromEnv,
  hashPasswordScrypt,
  isAdminSetupRequired,
  timingSafeEqualStrings,
  verifyPasswordServer,
} from './auth.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE_PATH = path.resolve(DATA_DIR, 'mtms-clinic-db.json');
const BACKUPS_DIR = path.resolve(DATA_DIR, 'backups');

let mutexQueue: Promise<unknown> = Promise.resolve();

export function withServerLock<T>(task: () => Promise<T>): Promise<T> {
  const next = mutexQueue.then(task, task);
  mutexQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function getTodayIsoServer(): string {
  return new Date().toISOString().slice(0, 10);
}

function getNowTimeServer(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function createServerId(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function isPrimaryAdminUser(
  u: Pick<StaffUser, 'id' | 'username' | 'credentialsLocked'>,
): boolean {
  return (
    u.id === 'usr_admin_primary' ||
    u.username.toLowerCase() === 'admin' ||
    Boolean(u.credentialsLocked)
  );
}

export function createInitialServerDb(): MtmsDatabase {
  const nowIso = new Date().toISOString();
  const adminUser: StaffUser = {
    id: 'usr_admin_primary',
    username: 'admin',
    fullName: 'Pentadbir Sistem MTMS',
    role: 'Admin',
    mmcOrRegistrationNo: 'KKM-ADMIN-001',
    passwordHash: '',
    active: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const openingLedger: PsychotropicLedgerEntry = {
    id: 'ldg_opening_seed',
    entryType: 'MASUK',
    entryDate: getTodayIsoServer(),
    entryTime: getNowTimeServer(),
    volumeMl: 2000,
    strengthMg: 10000,
    balanceAfterMl: 2000,
    referenceNo: 'BAKI-AWAL-2026',
    batchNo: 'KKM-2026-MTD01',
    expiryDate: '2027-12-31',
    recordedBy: 'Pentadbir Sistem MTMS',
    notes: 'Baki pembukaan stok sirap Methadone HCl 5mg/ml (Lampiran 22).',
    createdAt: nowIso,
  };

  return {
    version: 1,
    serverRevision: 1,
    lastSyncedAt: nowIso,
    facilitySettings: {
      ...DEFAULT_FACILITY_SETTINGS,
      updatedAt: nowIso,
    },
    sopConfig: {
      ...DEFAULT_SOP_CONFIG,
      lftUpperBounds: { ...DEFAULT_SOP_CONFIG.lftUpperBounds },
      updatedAt: nowIso,
    },
    users: [adminUser],
    staffAccountRequests: [],
    patients: [],
    dispensingRecords: [],
    psychotropicLedger: [openingLedger],
    psychotropicIndents: [],
    dailyReconciliations: [],
    urineTests: [],
    labScreenings: [],
    ekgRecords: [],
    clinicalAssessments: [],
    incidentReports: [],
    officialDocumentLogs: [],
    monthlyRetenSubmissions: [],
    adminReferrals: [],
    auditLogs: [
      {
        id: createServerId('aud'),
        timestamp: nowIso,
        userId: 'system',
        userName: 'Pelayan MTMS',
        role: 'Sistem',
        action: 'INISIALISASI_PELAYAN_BERPUSAT',
        module: 'Sistem',
        details:
          'Pangkalan data berpusat MTMS dimulakan dengan penyegerakan pelbagai kaunter & baki pembukaan lejar 2,000 ml.',
      },
    ],
  };
}

async function ensureDirectories(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(BACKUPS_DIR, { recursive: true });
}

async function writeAtomicJson(targetPath: string, data: unknown): Promise<void> {
  await ensureDirectories();
  const tmpPath = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, targetPath);
}

async function ensureDailyBackupSnapshot(db: MtmsDatabase): Promise<void> {
  const today = getTodayIsoServer();
  const dailyName = `mtms-auto-${today}.json`;
  const targetPath = path.resolve(BACKUPS_DIR, dailyName);
  try {
    await fs.access(targetPath);
    // Keep auto-backup refreshed periodically without slowing every request; update if file older than 10 min
    const stat = await fs.stat(targetPath);
    if (Date.now() - stat.mtimeMs < 10 * 60 * 1000) {
      return;
    }
  } catch {
    // does not exist yet
  }
  await writeAtomicJson(targetPath, sanitizeDbForClient(db));
}

export async function readServerDb(): Promise<MtmsDatabase> {
  await ensureDirectories();
  try {
    const raw = await fs.readFile(DB_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<MtmsDatabase>;
    const base = createInitialServerDb();
    return {
      ...base,
      ...parsed,
      facilitySettings: {
        ...base.facilitySettings,
        ...(parsed.facilitySettings || {}),
      },
      sopConfig: {
        ...base.sopConfig,
        ...(parsed.sopConfig || {}),
        lftUpperBounds: {
          ...base.sopConfig.lftUpperBounds,
          ...(parsed.sopConfig?.lftUpperBounds || {}),
        },
      },
      users:
        Array.isArray(parsed.users) && parsed.users.length > 0
          ? parsed.users
          : base.users,
      staffAccountRequests: Array.isArray(parsed.staffAccountRequests)
        ? parsed.staffAccountRequests
        : [],
      patients: Array.isArray(parsed.patients) ? parsed.patients : [],
      dispensingRecords: Array.isArray(parsed.dispensingRecords)
        ? parsed.dispensingRecords
        : [],
      psychotropicLedger:
        Array.isArray(parsed.psychotropicLedger) &&
        parsed.psychotropicLedger.length > 0
          ? parsed.psychotropicLedger
          : base.psychotropicLedger,
      psychotropicIndents: Array.isArray(parsed.psychotropicIndents)
        ? parsed.psychotropicIndents
        : [],
      dailyReconciliations: Array.isArray(parsed.dailyReconciliations)
        ? parsed.dailyReconciliations
        : [],
      urineTests: Array.isArray(parsed.urineTests) ? parsed.urineTests : [],
      labScreenings: Array.isArray(parsed.labScreenings)
        ? parsed.labScreenings
        : [],
      ekgRecords: Array.isArray(parsed.ekgRecords) ? parsed.ekgRecords : [],
      clinicalAssessments: Array.isArray(parsed.clinicalAssessments)
        ? parsed.clinicalAssessments
        : [],
      incidentReports: Array.isArray(parsed.incidentReports)
        ? parsed.incidentReports
        : [],
      officialDocumentLogs: Array.isArray(parsed.officialDocumentLogs)
        ? parsed.officialDocumentLogs
        : [],
      monthlyRetenSubmissions: Array.isArray(parsed.monthlyRetenSubmissions)
        ? parsed.monthlyRetenSubmissions
        : [],
      adminReferrals: Array.isArray(parsed.adminReferrals)
        ? parsed.adminReferrals
        : [],
      auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
      serverRevision: Number(parsed.serverRevision || 1),
      lastSyncedAt: parsed.lastSyncedAt || new Date().toISOString(),
    };
  } catch {
    const initial = createInitialServerDb();
    await writeAtomicJson(DB_FILE_PATH, initial);
    return initial;
  }
}

export async function writeServerDb(db: MtmsDatabase): Promise<MtmsDatabase> {
  const nextDb: MtmsDatabase = {
    ...db,
    serverRevision: Number(db.serverRevision || 1),
    lastSyncedAt: new Date().toISOString(),
  };
  await writeAtomicJson(DB_FILE_PATH, nextDb);
  await ensureDailyBackupSnapshot(nextDb);
  return nextDb;
}

export function sanitizeDbForClient(db: MtmsDatabase): MtmsDatabase {
  return {
    ...db,
    users: db.users.map((u) => ({
      ...u,
      passwordHash: '',
      pendingPassword: undefined,
    })),
    staffAccountRequests: (db.staffAccountRequests || []).map((req) => ({
      ...req,
      pendingPasswordHash: undefined,
      hasProposedPassword: Boolean(
        req.pendingPasswordHash || req.hasProposedPassword,
      ),
    })),
  };
}

export async function setupInitialAdminOnServer(payload: {
  fullName: string;
  password: string;
  mmcOrRegistrationNo?: string;
}): Promise<{ db: MtmsDatabase; session: AuthSession }> {
  return withServerLock(async () => {
    const db = await readServerDb();
    if (!isAdminSetupRequired(db.users)) {
      throw new Error(
        'Akaun pentadbir telah pun dikonfigurasikan. Sila log masuk menggunakan kata laluan anda.',
      );
    }
    const cleanPass = payload.password.trim();
    if (cleanPass.length < 6) {
      throw new Error('Kata laluan pentadbir mestilah sekurang-kurangnya 6 aksara.');
    }

    const nowIso = new Date().toISOString();
    const hashed = hashPasswordScrypt(cleanPass);
    const existingAdmin = db.users.find(
      (u) => u.username.toLowerCase() === 'admin' || u.role === 'Admin',
    );

    const updatedAdmin: StaffUser = existingAdmin
      ? {
          ...existingAdmin,
          fullName: payload.fullName.trim() || existingAdmin.fullName,
          mmcOrRegistrationNo:
            payload.mmcOrRegistrationNo?.trim() ||
            existingAdmin.mmcOrRegistrationNo,
          passwordHash: hashed,
          active: true,
          lastLoginAt: nowIso,
          updatedAt: nowIso,
        }
      : {
          id: 'usr_admin_primary',
          username: 'admin',
          fullName: payload.fullName.trim() || 'Pentadbir Sistem MTMS',
          role: 'Admin',
          mmcOrRegistrationNo:
            payload.mmcOrRegistrationNo?.trim() || 'KKM-ADMIN-001',
          passwordHash: hashed,
          active: true,
          createdAt: nowIso,
          updatedAt: nowIso,
          lastLoginAt: nowIso,
        };

    const nextUsers = existingAdmin
      ? db.users.map((u) => (u.id === existingAdmin.id ? updatedAdmin : u))
      : [updatedAdmin, ...db.users];

    const session: AuthSession = {
      userId: updatedAdmin.id,
      username: updatedAdmin.username,
      fullName: updatedAdmin.fullName,
      role: updatedAdmin.role,
      loggedInAt: nowIso,
    };

    const nextDb = await writeServerDb({
      ...db,
      serverRevision: (db.serverRevision || 1) + 1,
      users: nextUsers,
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: nowIso,
          userId: updatedAdmin.id,
          userName: updatedAdmin.fullName,
          role: updatedAdmin.role,
          action: 'PERSEDIAAN_PENTADBIR_AWAL',
          module: 'Auth' as const,
          details: `Kata laluan akaun pentadbir utama (${updatedAdmin.username}) ditetapkan pada pelayan.`,
        },
        ...db.auditLogs,
      ].slice(0, 2000),
    });

    return { db: nextDb, session };
  });
}

export async function authenticateOnServer(
  username: string,
  password: string,
): Promise<{ db: MtmsDatabase; session: AuthSession }> {
  return withServerLock(async () => {
    const db = await readServerDb();
    const cleanUser = username.trim().toLowerCase();
    const user = db.users.find((u) => u.username.toLowerCase() === cleanUser);

    if (!user) {
      throw new Error('Nama pengguna atau kata laluan tidak sah.');
    }
    if (!user.active) {
      throw new Error(
        'Akaun ini telah dinyahaktifkan. Sila hubungi Admin klinik.',
      );
    }

    const envAdminPass = getAdminPasscodeFromEnv();
    let authenticated = false;
    let upgradedHash = user.passwordHash;
    const useEnvAdminPass =
      cleanUser === 'admin' &&
      Boolean(envAdminPass) &&
      !(user.credentialsLocked && Boolean(user.passwordHash));

    if (useEnvAdminPass) {
      authenticated = timingSafeEqualStrings(password, envAdminPass);
    } else {
      const check = verifyPasswordServer(password, user.passwordHash);
      authenticated = check.valid;
      if (check.valid && check.needsUpgrade) {
        upgradedHash = hashPasswordScrypt(password);
      }
    }

    if (!authenticated) {
      throw new Error('Nama pengguna atau kata laluan tidak sah.');
    }

    const nowIso = new Date().toISOString();
    const updatedUsers = db.users.map((u) =>
      u.id === user.id
        ? { ...u, passwordHash: upgradedHash, lastLoginAt: nowIso }
        : u,
    );

    const session: AuthSession = {
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      role: user.role,
      loggedInAt: nowIso,
    };

    const nextDb = await writeServerDb({
      ...db,
      serverRevision: (db.serverRevision || 1) + 1,
      users: updatedUsers,
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: nowIso,
          userId: user.id,
          userName: user.fullName,
          role: user.role,
          action: 'LOG_MASUK_PELAYAN',
          module: 'Auth' as const,
          details: `${user.fullName} (${user.role}) log masuk melalui sesi pelayan berpusat.`,
        },
        ...db.auditLogs,
      ].slice(0, 2000),
    });

    return { db: nextDb, session };
  });
}

export async function verifyStaffCredentialsOnServer(
  userIdOrUsername: string,
  password: string,
): Promise<{
  id: string;
  username: string;
  fullName: string;
  role: StaffUser['role'];
  mmcOrRegistrationNo?: string;
}> {
  const db = await readServerDb();
  const target = db.users.find(
    (u) =>
      u.id === userIdOrUsername ||
      u.username.toLowerCase() === userIdOrUsername.trim().toLowerCase(),
  );
  if (!target || !target.active) {
    throw new Error('Akaun staf pengesah tidak ditemui atau tidak aktif.');
  }

  const envAdminPass = getAdminPasscodeFromEnv();
  const isEnvAdmin =
    target.username.toLowerCase() === 'admin' &&
    Boolean(envAdminPass) &&
    !(target.credentialsLocked && Boolean(target.passwordHash));
  const ok = isEnvAdmin
    ? timingSafeEqualStrings(password, envAdminPass)
    : verifyPasswordServer(password, target.passwordHash).valid;

  if (!ok) {
    throw new Error('Kata laluan pengesahan staf tidak sah.');
  }

  return {
    id: target.id,
    username: target.username,
    fullName: target.fullName,
    role: target.role,
    mmcOrRegistrationNo: target.mmcOrRegistrationNo,
  };
}

export async function commitClientDatabaseUpdate(
  incomingDb: MtmsDatabase,
  session: AuthSession,
  expectedRevision?: number,
): Promise<{ db: MtmsDatabase; conflictRecovered: boolean }> {
  return withServerLock(async () => {
    const currentDb = await readServerDb();
    const currentRev = currentDb.serverRevision || 1;
    const isStale =
      typeof expectedRevision === 'number' && expectedRevision !== currentRev;

    if (isStale) {
      const err = new Error(
        `Konflik kemas kini serentak (Semakan kaunter #${expectedRevision} ketinggalan berbanding pelayan #${currentRev}). Data terkini daripada pelayan dimuat semula.`,
      ) as Error & { statusCode?: number; latestDb?: MtmsDatabase };
      err.statusCode = 409;
      err.latestDb = currentDb;
      throw err;
    }

    const existingUsersById = new Map(currentDb.users.map((u) => [u.id, u]));
    const existingPrimaryAdmin = currentDb.users.find(
      (u) => u.id === 'usr_admin_primary' || u.username.toLowerCase() === 'admin',
    );
    const isAdmin = session.role === 'Admin';

    // Preserve real server password hashes & process pendingPassword via scrypt (Admin only for user mutations)
    let nextUsers: StaffUser[] = isAdmin
      ? incomingDb.users.map((u) => {
          const existing = existingUsersById.get(u.id);
          const lockedPrimary =
            isPrimaryAdminUser(u) ||
            (existing ? isPrimaryAdminUser(existing) : false);

          if (lockedPrimary) {
            const lockedHash =
              existing?.passwordHash ||
              existingPrimaryAdmin?.passwordHash ||
              (u.passwordHash &&
              (u.passwordHash.startsWith('scrypt:') ||
                u.passwordHash.startsWith('sha256:'))
                ? u.passwordHash
                : '');
            const cleanLockedAdmin: StaffUser = {
              ...(existing || u),
              ...u,
              id: existing?.id || u.id || 'usr_admin_primary',
              username: 'admin',
              role: 'Admin',
              active: true,
              credentialsLocked: true,
              passwordHash: lockedHash,
            };
            delete cleanLockedAdmin.pendingPassword;
            return cleanLockedAdmin;
          }

          if (u.username.trim().toLowerCase() === 'admin') {
            throw new Error(
              'Nama pengguna "admin" dikhaskan secara kekal untuk Pentadbir Utama.',
            );
          }

          let nextHash = existing?.passwordHash || '';
          if (u.pendingPassword && u.pendingPassword.trim().length > 0) {
            nextHash = hashPasswordScrypt(u.pendingPassword.trim());
          } else if (
            !nextHash &&
            u.passwordHash &&
            (u.passwordHash.startsWith('scrypt:') ||
              u.passwordHash.startsWith('sha256:'))
          ) {
            nextHash = u.passwordHash;
          }
          const cleanUser: StaffUser = {
            ...u,
            passwordHash: nextHash,
          };
          delete cleanUser.pendingPassword;
          return cleanUser;
        })
      : currentDb.users;

    if (
      isAdmin &&
      existingPrimaryAdmin &&
      !nextUsers.some((u) => isPrimaryAdminUser(u))
    ) {
      nextUsers = [
        {
          ...existingPrimaryAdmin,
          username: 'admin',
          role: 'Admin',
          active: true,
          credentialsLocked: true,
        },
        ...nextUsers,
      ];
    }

    const strength =
      (isAdmin
        ? incomingDb.sopConfig?.methadoneStrengthMgPerMl
        : currentDb.sopConfig.methadoneStrengthMgPerMl) || 5;

    const recalculatedLedger = recalculateLedgerBalances(
      incomingDb.psychotropicLedger || currentDb.psychotropicLedger,
      strength,
    );

    const nextDb: MtmsDatabase = {
      ...currentDb,
      ...incomingDb,
      facilitySettings: isAdmin
        ? incomingDb.facilitySettings
        : currentDb.facilitySettings,
      sopConfig: isAdmin ? incomingDb.sopConfig : currentDb.sopConfig,
      users: nextUsers,
      staffAccountRequests: currentDb.staffAccountRequests || [],
      psychotropicLedger: recalculatedLedger,
      serverRevision: currentRev + 1,
      lastSyncedAt: new Date().toISOString(),
    };

    const persisted = await writeServerDb(nextDb);
    return { db: persisted, conflictRecovered: false };
  });
}

function nextRequestCode(
  prefix: 'REG' | 'RST',
  existing: StaffAccountRequest[],
): string {
  const ym = new Date().toISOString().slice(0, 7).replace('-', '');
  const seq = String(existing.length + 1).padStart(3, '0');
  const suffix = crypto.randomBytes(1).toString('hex').toUpperCase();
  return `${prefix}-${ym}-${seq}${suffix}`;
}

export async function submitRegistrationRequestOnServer(payload: {
  fullName: string;
  username: string;
  role: ClinicalUserRole;
  registrationNo: string;
  password: string;
}): Promise<{ db: MtmsDatabase; request: StaffAccountRequest }> {
  return withServerLock(async () => {
    const db = await readServerDb();
    const cleanName = (payload.fullName || '').trim();
    const cleanUsername = (payload.username || '').trim();
    const cleanRegNo = (payload.registrationNo || '').trim();
    const cleanPassword = payload.password || '';

    if (cleanName.length < 3) {
      throw new Error('Nama penuh mestilah sekurang-kurangnya 3 aksara.');
    }
    if (!CLINICAL_USER_ROLES.includes(payload.role)) {
      throw new Error(
        'Hanya peranan klinikal (Pegawai Perubatan, Pegawai Farmasi, PPP / Jururawat) dibenarkan untuk pendaftaran kendiri.',
      );
    }
    const usernameErr = validateUsernameFormat(cleanUsername);
    if (usernameErr) {
      throw new Error(usernameErr);
    }
    if (cleanRegNo.length < 3) {
      throw new Error(
        'Nombor pendaftaran profesional wajib diisi (sekurang-kurangnya 3 aksara).',
      );
    }
    const pwCheck = evaluatePasswordPolicy(cleanPassword);
    if (!pwCheck.isValid) {
      throw new Error(
        pwCheck.errorMessage || 'Kata laluan tidak mematuhi polisi keselamatan.',
      );
    }

    const existingRequests = db.staffAccountRequests || [];
    const usernameTakenInUsers = db.users.some(
      (u) => u.username.toLowerCase() === cleanUsername.toLowerCase(),
    );
    const usernameTakenInPending = existingRequests.some(
      (r) =>
        r.status === 'Menunggu Kelulusan' &&
        (r.requestedUsername?.toLowerCase() === cleanUsername.toLowerCase() ||
          r.proposedUsername?.toLowerCase() === cleanUsername.toLowerCase()),
    );

    if (usernameTakenInUsers || usernameTakenInPending) {
      throw new Error(
        `Nama pengguna "${cleanUsername}" telah digunakan atau sedang menunggu kelulusan.`,
      );
    }

    const nowIso = new Date().toISOString();
    const regSpec = getRegistrationFieldSpec(payload.role);
    const newRequest: StaffAccountRequest = {
      id: createServerId('req'),
      requestCode: nextRequestCode('REG', existingRequests),
      requestType: 'registration',
      status: 'Menunggu Kelulusan',
      submittedAt: nowIso,
      fullName: cleanName,
      role: payload.role,
      registrationNo: cleanRegNo,
      registrationLabel: regSpec.shortLabel,
      medicalOfficerRegNo:
        payload.role === 'Pegawai Perubatan' ? cleanRegNo : undefined,
      pharmacistRegNo:
        payload.role === 'Pegawai Farmasi' ? cleanRegNo : undefined,
      assistantMedicalOfficerRegNo:
        payload.role === 'PPP / Jururawat' ? cleanRegNo : undefined,
      requestedUsername: cleanUsername,
      pendingPasswordHash: hashPasswordScrypt(cleanPassword),
      hasProposedPassword: true,
    };

    const nextDb = await writeServerDb({
      ...db,
      serverRevision: (db.serverRevision || 1) + 1,
      staffAccountRequests: [newRequest, ...existingRequests],
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: nowIso,
          userId: 'public_auth',
          userName: cleanName,
          role: payload.role,
          action: 'PERMOHONAN_DAFTAR_STAF',
          module: 'Auth' as const,
          details: `Permohonan pendaftaran staf baru (${newRequest.requestCode}): ${cleanName} (${cleanUsername} · ${payload.role} · ${cleanRegNo}) dihantar ke Administrator Task.`,
        },
        ...db.auditLogs,
      ].slice(0, 2000),
    });

    return { db: nextDb, request: newRequest };
  });
}

export async function submitResetRequestOnServer(payload: {
  requestType: Exclude<AccountRequestType, 'registration'>;
  role: ClinicalUserRole;
  identifier: string;
  registrationNo: string;
  proposedUsername?: string;
  proposedPassword?: string;
  reasonNotes?: string;
}): Promise<{ db: MtmsDatabase; request: StaffAccountRequest }> {
  return withServerLock(async () => {
    const db = await readServerDb();
    const cleanIdentifier = (payload.identifier || '').trim().toLowerCase();
    const cleanRegNo = (payload.registrationNo || '').trim().toLowerCase();
    const needsUsername =
      payload.requestType === 'reset_username' ||
      payload.requestType === 'reset_both';
    const needsPassword =
      payload.requestType === 'reset_password' ||
      payload.requestType === 'reset_both';

    if (!CLINICAL_USER_ROLES.includes(payload.role)) {
      throw new Error('Peranan klinikal tidak sah untuk permohonan reset.');
    }
    if (!cleanIdentifier || cleanRegNo.length < 3) {
      throw new Error(
        'Sila masukkan Nama Pengguna / Nama Penuh serta Nombor Pendaftaran Profesional untuk pengesahan.',
      );
    }
    if (!needsUsername && !needsPassword) {
      throw new Error('Jenis permohonan reset tidak sah.');
    }

    const cleanProposedUsername = (payload.proposedUsername || '').trim();
    if (needsUsername) {
      const uErr = validateUsernameFormat(cleanProposedUsername);
      if (uErr) throw new Error(uErr);
    }

    const cleanProposedPassword = payload.proposedPassword || '';
    if (needsPassword) {
      const pwCheck = evaluatePasswordPolicy(cleanProposedPassword);
      if (!pwCheck.isValid) {
        throw new Error(
          pwCheck.errorMessage ||
            'Kata laluan baru tidak mematuhi polisi keselamatan.',
        );
      }
    }

    // Match active non-Admin clinical user by role + (username or fullName) + registration number
    const matchedUser = db.users.find((u) => {
      if (!u.active || u.role === 'Admin' || u.role !== payload.role) {
        return false;
      }
      const idMatches =
        u.username.toLowerCase() === cleanIdentifier ||
        u.fullName.toLowerCase() === cleanIdentifier;
      if (!idMatches) return false;

      const knownRegs = [
        u.mmcOrRegistrationNo,
        u.medicalOfficerRegNo,
        u.pharmacistRegNo,
        u.assistantMedicalOfficerRegNo,
      ]
        .filter((v): v is string => Boolean(v && v.trim()))
        .map((v) => v.trim().toLowerCase());

      return knownRegs.includes(cleanRegNo);
    });

    if (!matchedUser) {
      throw new Error(
        'Maklumat pengesahan identiti tidak sepadan dengan mana-mana akaun staf aktif. Sila semak semula atau hubungi Admin klinik.',
      );
    }

    const existingRequests = db.staffAccountRequests || [];
    if (needsUsername) {
      const collisionInUsers = db.users.some(
        (u) =>
          u.id !== matchedUser.id &&
          u.username.toLowerCase() === cleanProposedUsername.toLowerCase(),
      );
      const collisionInPending = existingRequests.some(
        (r) =>
          r.status === 'Menunggu Kelulusan' &&
          (r.requestedUsername?.toLowerCase() ===
            cleanProposedUsername.toLowerCase() ||
            r.proposedUsername?.toLowerCase() ===
              cleanProposedUsername.toLowerCase()),
      );
      if (collisionInUsers || collisionInPending) {
        throw new Error(
          `Nama pengguna baharu "${cleanProposedUsername}" telah digunakan. Sila pilih nama pengguna lain.`,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const regSpec = getRegistrationFieldSpec(payload.role);
    const displayReg =
      matchedUser.mmcOrRegistrationNo || payload.registrationNo.trim();

    const newRequest: StaffAccountRequest = {
      id: createServerId('req'),
      requestCode: nextRequestCode('RST', existingRequests),
      requestType: payload.requestType,
      status: 'Menunggu Kelulusan',
      submittedAt: nowIso,
      fullName: matchedUser.fullName,
      role: payload.role,
      registrationNo: displayReg,
      registrationLabel: regSpec.shortLabel,
      medicalOfficerRegNo: matchedUser.medicalOfficerRegNo,
      pharmacistRegNo: matchedUser.pharmacistRegNo,
      assistantMedicalOfficerRegNo: matchedUser.assistantMedicalOfficerRegNo,
      targetUserId: matchedUser.id,
      currentUsername: matchedUser.username,
      proposedUsername: needsUsername ? cleanProposedUsername : undefined,
      pendingPasswordHash: needsPassword
        ? hashPasswordScrypt(cleanProposedPassword)
        : undefined,
      hasProposedPassword: needsPassword,
      reasonNotes: payload.reasonNotes?.trim() || undefined,
    };

    const actionText =
      payload.requestType === 'reset_both'
        ? 'Reset Nama Pengguna & Kata Laluan'
        : payload.requestType === 'reset_username'
          ? 'Reset Nama Pengguna'
          : 'Reset Kata Laluan';

    const nextDb = await writeServerDb({
      ...db,
      serverRevision: (db.serverRevision || 1) + 1,
      staffAccountRequests: [newRequest, ...existingRequests],
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: nowIso,
          userId: matchedUser.id,
          userName: matchedUser.fullName,
          role: matchedUser.role,
          action: 'PERMOHONAN_RESET_AKSES_STAF',
          module: 'Auth' as const,
          details: `Permohonan ${actionText} (${newRequest.requestCode}) untuk ${matchedUser.fullName} (${matchedUser.username}) dihantar ke Administrator Task.`,
        },
        ...db.auditLogs,
      ].slice(0, 2000),
    });

    return { db: nextDb, request: newRequest };
  });
}

export async function resolveStaffAccountRequestOnServer(
  requestId: string,
  decision: 'approve' | 'reject',
  adminNote: string | undefined,
  session: AuthSession,
): Promise<{ db: MtmsDatabase; resolvedRequest: StaffAccountRequest }> {
  if (session.role !== 'Admin') {
    throw new Error(
      'Hanya Pentadbir (Admin) dibenarkan meluluskan atau menolak permohonan akaun.',
    );
  }

  return withServerLock(async () => {
    const db = await readServerDb();
    const requests = db.staffAccountRequests || [];
    const targetReq = requests.find((r) => r.id === requestId);
    if (!targetReq) {
      throw new Error('Permohonan tidak ditemui dalam senarai Administrator Task.');
    }
    if (targetReq.status !== 'Menunggu Kelulusan') {
      throw new Error(
        `Permohonan ${targetReq.requestCode} telah pun diproses (${targetReq.status}).`,
      );
    }

    const nowIso = new Date().toISOString();
    const cleanAdminNote = adminNote?.trim() || undefined;

    if (decision === 'reject') {
      const updatedReq: StaffAccountRequest = {
        ...targetReq,
        status: 'Ditolak',
        resolvedAt: nowIso,
        resolvedBy: session.fullName,
        adminNote: cleanAdminNote || 'Ditolak oleh Admin klinik.',
        pendingPasswordHash: undefined,
      };
      const nextRequests = requests.map((r) =>
        r.id === requestId ? updatedReq : r,
      );
      const nextDb = await writeServerDb({
        ...db,
        serverRevision: (db.serverRevision || 1) + 1,
        staffAccountRequests: nextRequests,
        auditLogs: [
          {
            id: createServerId('aud'),
            timestamp: nowIso,
            userId: session.userId,
            userName: session.fullName,
            role: session.role,
            action: 'TOLAK_PERMOHONAN_STAF',
            module: 'Auth' as const,
            details: `Permohonan ${updatedReq.requestCode} (${updatedReq.fullName} · ${updatedReq.role}) ditolak oleh ${session.fullName}${cleanAdminNote ? `: ${cleanAdminNote}` : '.'}`,
          },
          ...db.auditLogs,
        ].slice(0, 2000),
      });
      return { db: nextDb, resolvedRequest: updatedReq };
    }

    // decision === 'approve'
    let nextUsers = [...db.users];
    let auditAction = 'LULUS_PENDAFTARAN_STAF';
    let auditDetail = '';

    if (targetReq.requestType === 'registration') {
      const requestedUsername = (targetReq.requestedUsername || '').trim();
      if (!requestedUsername || !targetReq.pendingPasswordHash) {
        throw new Error(
          'Data kelayakan permohonan pendaftaran tidak lengkap pada pelayan.',
        );
      }
      if (requestedUsername.toLowerCase() === 'admin') {
        throw new Error(
          'Nama pengguna "admin" dikhaskan secara kekal untuk Pentadbir Utama.',
        );
      }
      if (
        nextUsers.some(
          (u) => u.username.toLowerCase() === requestedUsername.toLowerCase(),
        )
      ) {
        throw new Error(
          `Nama pengguna "${requestedUsername}" sudah wujud dalam senarai staf aktif.`,
        );
      }

      const newUser: StaffUser = {
        id: createServerId('usr'),
        username: requestedUsername,
        fullName: targetReq.fullName,
        role: targetReq.role,
        mmcOrRegistrationNo: targetReq.registrationNo,
        medicalOfficerRegNo: targetReq.medicalOfficerRegNo,
        pharmacistRegNo: targetReq.pharmacistRegNo,
        assistantMedicalOfficerRegNo: targetReq.assistantMedicalOfficerRegNo,
        passwordHash: targetReq.pendingPasswordHash,
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      nextUsers = [...nextUsers, newUser];
      auditAction = 'LULUS_PENDAFTARAN_STAF';
      auditDetail = `Permohonan pendaftaran baru ${targetReq.requestCode} diluluskan oleh ${session.fullName}: ${newUser.fullName} (${newUser.username} · ${newUser.role} · ${targetReq.registrationNo}).`;
    } else {
      const targetUser = nextUsers.find(
        (u) =>
          u.id === targetReq.targetUserId ||
          (targetReq.currentUsername &&
            u.username.toLowerCase() ===
              targetReq.currentUsername.toLowerCase()),
      );
      if (!targetUser) {
        throw new Error('Akaun staf sasaran bagi permohonan reset tidak ditemui.');
      }
      if (isPrimaryAdminUser(targetUser)) {
        throw new Error(
          'Akaun Pentadbir Utama (admin) dikunci secara kekal dan tidak boleh direset.',
        );
      }

      const nextUsername = targetReq.proposedUsername?.trim() || targetUser.username;
      if (
        nextUsername.toLowerCase() !== targetUser.username.toLowerCase() &&
        nextUsers.some(
          (u) =>
            u.id !== targetUser.id &&
            u.username.toLowerCase() === nextUsername.toLowerCase(),
        )
      ) {
        throw new Error(
          `Nama pengguna baharu "${nextUsername}" telah digunakan oleh staf lain.`,
        );
      }

      const nextPasswordHash =
        targetReq.pendingPasswordHash || targetUser.passwordHash;

      nextUsers = nextUsers.map((u) =>
        u.id === targetUser.id
          ? {
              ...u,
              username: nextUsername,
              passwordHash: nextPasswordHash,
              updatedAt: nowIso,
            }
          : u,
      );
      auditAction = 'LULUS_RESET_AKSES_STAF';
      auditDetail = `Permohonan reset ${targetReq.requestCode} untuk ${targetUser.fullName} diluluskan oleh ${session.fullName}${targetReq.proposedUsername ? ` (Username baharu: ${nextUsername})` : ''}${targetReq.pendingPasswordHash ? ' (Kata laluan baharu diaktifkan)' : ''}.`;
    }

    const resolvedReq: StaffAccountRequest = {
      ...targetReq,
      status: 'Diluluskan',
      resolvedAt: nowIso,
      resolvedBy: session.fullName,
      adminNote: cleanAdminNote,
      pendingPasswordHash: undefined,
    };

    const nextRequests = requests.map((r) =>
      r.id === requestId ? resolvedReq : r,
    );

    const nextDb = await writeServerDb({
      ...db,
      serverRevision: (db.serverRevision || 1) + 1,
      users: nextUsers,
      staffAccountRequests: nextRequests,
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: nowIso,
          userId: session.userId,
          userName: session.fullName,
          role: session.role,
          action: auditAction,
          module: 'Auth' as const,
          details: auditDetail,
        },
        ...db.auditLogs,
      ].slice(0, 2000),
    });

    return { db: nextDb, resolvedRequest: resolvedReq };
  });
}

export interface ServerBackupInfo {
  filename: string;
  sizeBytes: number;
  createdAt: string;
}

export async function listServerBackups(): Promise<ServerBackupInfo[]> {
  await ensureDirectories();
  const entries = await fs.readdir(BACKUPS_DIR);
  const files = entries.filter((f) => f.endsWith('.json'));
  const results: ServerBackupInfo[] = [];
  for (const filename of files) {
    const resolved = path.resolve(BACKUPS_DIR, filename);
    if (!resolved.startsWith(BACKUPS_DIR + path.sep)) continue;
    const stat = await fs.stat(resolved);
    results.push({
      filename,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
    });
  }
  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createManualServerBackup(
  session: AuthSession,
): Promise<ServerBackupInfo> {
  return withServerLock(async () => {
    const db = await readServerDb();
    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, '-')
      .slice(0, 19);
    const filename = `mtms-manual-${stamp}.json`;
    const targetPath = path.resolve(BACKUPS_DIR, filename);
    if (!targetPath.startsWith(BACKUPS_DIR + path.sep)) {
      throw new Error('Nama fail sandaran tidak sah.');
    }
    const payload = sanitizeDbForClient(db);
    await writeAtomicJson(targetPath, payload);

    const nextDb = await writeServerDb({
      ...db,
      serverRevision: (db.serverRevision || 1) + 1,
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: new Date().toISOString(),
          userId: session.userId,
          userName: session.fullName,
          role: session.role,
          action: 'CIPTA_SANDARAN_PELAYAN',
          module: 'Sistem',
          details: `Snapshot sandaran manual pelayan dicipta: ${filename}.`,
        },
        ...db.auditLogs,
      ],
    });
    void nextDb;
    const stat = await fs.stat(targetPath);
    return {
      filename,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
    };
  });
}

export async function restoreServerBackupByName(
  filename: string,
  session: AuthSession,
): Promise<MtmsDatabase> {
  return withServerLock(async () => {
    const cleanName = path.basename(filename);
    if (!cleanName.endsWith('.json')) {
      throw new Error('Format fail sandaran tidak sah.');
    }
    const resolved = path.resolve(BACKUPS_DIR, cleanName);
    if (!resolved.startsWith(BACKUPS_DIR + path.sep)) {
      throw new Error('Laluan fail sandaran tidak dibenarkan.');
    }
    const raw = await fs.readFile(resolved, 'utf8');
    const parsed = JSON.parse(raw) as MtmsDatabase;
    const current = await readServerDb();

    const currentPrimaryAdmin = current.users.find(
      (cu) => cu.id === 'usr_admin_primary' || cu.username.toLowerCase() === 'admin',
    );

    let restoredUsers: StaffUser[] = parsed.users.map((u) => {
      const currentMatch = current.users.find((cu) => cu.id === u.id);
      const lockedPrimary =
        isPrimaryAdminUser(u) ||
        (currentMatch ? isPrimaryAdminUser(currentMatch) : false);

      if (lockedPrimary) {
        return {
          ...u,
          id: currentPrimaryAdmin?.id || currentMatch?.id || u.id || 'usr_admin_primary',
          username: 'admin',
          role: 'Admin',
          active: true,
          credentialsLocked: true,
          passwordHash:
            currentPrimaryAdmin?.passwordHash ||
            currentMatch?.passwordHash ||
            u.passwordHash ||
            '',
          pendingPassword: undefined,
        };
      }

      return {
        ...u,
        passwordHash: u.passwordHash || currentMatch?.passwordHash || '',
        pendingPassword: undefined,
      };
    });

    if (
      currentPrimaryAdmin &&
      !restoredUsers.some((u) => isPrimaryAdminUser(u))
    ) {
      restoredUsers = [
        {
          ...currentPrimaryAdmin,
          username: 'admin',
          role: 'Admin',
          active: true,
          credentialsLocked: true,
        },
        ...restoredUsers,
      ];
    }

    const restored: MtmsDatabase = {
      ...parsed,
      // Preserve live credentials when restoring clinical data snapshots that omitted hashes
      users: restoredUsers,
      serverRevision: (current.serverRevision || 1) + 1,
      auditLogs: [
        {
          id: createServerId('aud'),
          timestamp: new Date().toISOString(),
          userId: session.userId,
          userName: session.fullName,
          role: session.role,
          action: 'PULIH_SANDARAN_PELAYAN',
          module: 'Sistem',
          details: `Pangkalan data dipulihkan daripada snapshot pelayan: ${cleanName}.`,
        },
        ...(parsed.auditLogs || []),
      ],
    };

    return writeServerDb(restored);
  });
}
