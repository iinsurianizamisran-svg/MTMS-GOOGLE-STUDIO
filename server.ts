import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  AccountRequestType,
  AuthSession,
  ClinicalUserRole,
  UserRole,
} from './src/types/auth.ts';
import type { MtmsDatabase } from './src/types/index.ts';
import {
  extractBearerToken,
  isAdminSetupRequired,
  isRoleAllowedForStaffVerify,
  signAuthToken,
  verifyAuthToken,
} from './server/auth.ts';
import {
  authenticateOnServer,
  commitClientDatabaseUpdate,
  createManualServerBackup,
  listServerBackups,
  readServerDb,
  resolveStaffAccountRequestOnServer,
  restoreServerBackupByName,
  sanitizeDbForClient,
  setupInitialAdminOnServer,
  submitRegistrationRequestOnServer,
  submitResetRequestOnServer,
  verifyStaffCredentialsOnServer,
  writeServerDb,
} from './server/store.ts';

interface AuthedSocket extends WebSocket {
  session?: AuthSession;
  counterId?: string;
}

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const wsClients = new Set<AuthedSocket>();

  function broadcastPresence() {
    const activeCounters = wsClients.size;
    const msg = JSON.stringify({
      type: 'presence:update',
      connectedCounters: activeCounters,
    });
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  function broadcastDbSync(db: MtmsDatabase, updatedBy: string) {
    const msg = JSON.stringify({
      type: 'db:sync',
      serverRevision: db.serverRevision || 1,
      updatedBy,
      db: sanitizeDbForClient(db),
      connectedCounters: wsClients.size,
    });
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(
        request.url || '/',
        `http://${request.headers.host || 'localhost'}`,
      );
      if (reqUrl.pathname !== '/ws') {
        return;
      }
      const token = reqUrl.searchParams.get('token') || '';
      const verified = verifyAuthToken(token);
      if (!verified) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        const authedWs = ws as AuthedSocket;
        authedWs.session = {
          userId: verified.userId,
          username: verified.username,
          fullName: verified.fullName,
          role: verified.role,
          loggedInAt: verified.loggedInAt,
        };
        wsClients.add(authedWs);
        broadcastPresence();

        authedWs.on('close', () => {
          wsClients.delete(authedWs);
          broadcastPresence();
        });
        authedWs.on('error', () => {
          wsClients.delete(authedWs);
          broadcastPresence();
        });
      });
    } catch {
      socket.destroy();
    }
  });

  function requireAuth(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) {
    const token = extractBearerToken(req);
    const verified = verifyAuthToken(token);
    if (!verified) {
      res.status(401).json({
        error: 'Sesi tidak sah atau telah tamat tempoh. Sila log masuk semula.',
      });
      return;
    }
    (req as express.Request & { authSession: AuthSession }).authSession = {
      userId: verified.userId,
      username: verified.username,
      fullName: verified.fullName,
      role: verified.role,
      loggedInAt: verified.loggedInAt,
    };
    next();
  }

  app.get('/api/health', async (_req, res) => {
    const db = await readServerDb();
    res.json({
      ok: true,
      serverRevision: db.serverRevision || 1,
      connectedCounters: wsClients.size,
    });
  });

  app.get('/api/auth/status', async (_req, res) => {
    try {
      const db = await readServerDb();
      res.json({
        needsAdminSetup: isAdminSetupRequired(db.users),
        facilitySettings: db.facilitySettings,
        connectedCounters: wsClients.size,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Gagal memeriksa status pelayan.',
      });
    }
  });

  app.post('/api/auth/setup-admin', async (req, res) => {
    try {
      const { fullName, password, mmcOrRegistrationNo } = req.body as {
        fullName?: string;
        password?: string;
        mmcOrRegistrationNo?: string;
      };
      if (!password || password.trim().length < 6) {
        res.status(400).json({
          error:
            'Kata laluan pentadbir mestilah sekurang-kurangnya 6 aksara.',
        });
        return;
      }
      const { db, session } = await setupInitialAdminOnServer({
        fullName: fullName || 'Pentadbir Sistem MTMS',
        password,
        mmcOrRegistrationNo,
      });
      const token = signAuthToken(session);
      res.json({
        token,
        session,
        db: sanitizeDbForClient(db),
        serverRevision: db.serverRevision || 1,
      });
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof Error
            ? err.message
            : 'Gagal melengkapkan persediaan pentadbir awal.',
      });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const { username, password } = req.body as {
        username?: string;
        password?: string;
      };
      if (!username || !password) {
        res
          .status(400)
          .json({ error: 'Nama pengguna dan kata laluan wajib diisi.' });
        return;
      }
      const { db, session } = await authenticateOnServer(username, password);
      const token = signAuthToken(session);
      res.json({
        token,
        session,
        db: sanitizeDbForClient(db),
        serverRevision: db.serverRevision || 1,
      });
    } catch (err) {
      res.status(401).json({
        error:
          err instanceof Error
            ? err.message
            : 'Nama pengguna atau kata laluan tidak sah.',
      });
    }
  });

  app.post('/api/auth/logout', requireAuth, async (req, res) => {
    const authSession = (
      req as express.Request & { authSession: AuthSession }
    ).authSession;
    try {
      const db = await readServerDb();
      const updated = await writeServerDb({
        ...db,
        serverRevision: (db.serverRevision || 1) + 1,
        auditLogs: [
          {
            id: `aud_${Date.now().toString(36)}`,
            timestamp: new Date().toISOString(),
            userId: authSession.userId,
            userName: authSession.fullName,
            role: authSession.role,
            action: 'LOG_KELUAR',
            module: 'Auth' as const,
            details: `${authSession.fullName} telah log keluar daripada sistem.`,
          },
          ...db.auditLogs,
        ].slice(0, 2000),
      });
      broadcastDbSync(updated, authSession.fullName);
    } catch {
      // ignore logout audit failures
    }
    res.json({ ok: true });
  });

  const publicAuthRateMap = new Map<string, number[]>();
  function checkPublicAuthRateLimit(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const recent = (publicAuthRateMap.get(ip) || []).filter(
      (ts) => now - ts < windowMs,
    );
    if (recent.length >= 20) {
      res.status(429).json({
        error:
          'Terlalu banyak percubaan daripada alamat ini. Sila cuba sebentar lagi.',
      });
      return;
    }
    recent.push(now);
    publicAuthRateMap.set(ip, recent);
    next();
  }

  app.post(
    '/api/auth/register-request',
    checkPublicAuthRateLimit,
    async (req, res) => {
      try {
        const { fullName, username, role, registrationNo, password } =
          req.body as {
            fullName?: string;
            username?: string;
            role?: ClinicalUserRole;
            registrationNo?: string;
            password?: string;
          };

        const { db, request } = await submitRegistrationRequestOnServer({
          fullName: fullName || '',
          username: username || '',
          role: role as ClinicalUserRole,
          registrationNo: registrationNo || '',
          password: password || '',
        });

        broadcastDbSync(db, request.fullName);

        res.status(201).json({
          ok: true,
          requestCode: request.requestCode,
          message: `Permohonan pendaftaran (${request.requestCode}) telah dihantar ke Administrator Task untuk kelulusan Admin klinik.`,
        });
      } catch (err) {
        res.status(400).json({
          error:
            err instanceof Error
              ? err.message
              : 'Gagal menghantar permohonan pendaftaran pengguna baru.',
        });
      }
    },
  );

  app.post(
    '/api/auth/reset-request',
    checkPublicAuthRateLimit,
    async (req, res) => {
      try {
        const {
          requestType,
          role,
          identifier,
          registrationNo,
          proposedUsername,
          proposedPassword,
          reasonNotes,
        } = req.body as {
          requestType?: Exclude<AccountRequestType, 'registration'>;
          role?: ClinicalUserRole;
          identifier?: string;
          registrationNo?: string;
          proposedUsername?: string;
          proposedPassword?: string;
          reasonNotes?: string;
        };

        const { db, request } = await submitResetRequestOnServer({
          requestType: requestType || 'reset_password',
          role: role as ClinicalUserRole,
          identifier: identifier || '',
          registrationNo: registrationNo || '',
          proposedUsername,
          proposedPassword,
          reasonNotes,
        });

        broadcastDbSync(db, request.fullName);

        res.status(201).json({
          ok: true,
          requestCode: request.requestCode,
          message: `Permohonan tetap semula akses (${request.requestCode}) telah dihantar ke Administrator Task untuk kelulusan Admin klinik.`,
        });
      } catch (err) {
        res.status(400).json({
          error:
            err instanceof Error
              ? err.message
              : 'Gagal menghantar permohonan tetap semula kata laluan / nama pengguna.',
        });
      }
    },
  );

  app.post(
    '/api/admin/account-requests/:id/resolve',
    requireAuth,
    async (req, res) => {
      const authSession = (
        req as express.Request & { authSession: AuthSession }
      ).authSession;
      if (authSession.role !== 'Admin') {
        res.status(403).json({
          error:
            'Hanya Pentadbir (Admin) dibenarkan meluluskan atau menolak permohonan akaun.',
        });
        return;
      }
      try {
        const requestId = req.params.id;
        const { decision, adminNote } = req.body as {
          decision?: 'approve' | 'reject';
          adminNote?: string;
        };
        if (decision !== 'approve' && decision !== 'reject') {
          res.status(400).json({ error: 'Keputusan tidak sah.' });
          return;
        }
        const { db, resolvedRequest } =
          await resolveStaffAccountRequestOnServer(
            requestId,
            decision,
            adminNote,
            authSession,
          );
        broadcastDbSync(db, authSession.fullName);
        res.json({
          ok: true,
          resolvedRequest: {
            ...resolvedRequest,
            pendingPasswordHash: undefined,
          },
          db: sanitizeDbForClient(db),
          serverRevision: db.serverRevision || 1,
        });
      } catch (err) {
        res.status(400).json({
          error:
            err instanceof Error
              ? err.message
              : 'Gagal memproses keputusan Administrator Task.',
        });
      }
    },
  );

  app.post('/api/auth/verify-staff', requireAuth, async (req, res) => {
    try {
      const { userIdOrUsername, password, requiredRoles } = req.body as {
        userIdOrUsername?: string;
        password?: string;
        requiredRoles?: UserRole[];
      };
      if (!userIdOrUsername || !password) {
        res
          .status(400)
          .json({ error: 'Identiti staf dan kata laluan wajib diisi.' });
        return;
      }
      const staff = await verifyStaffCredentialsOnServer(
        userIdOrUsername,
        password,
      );
      if (!isRoleAllowedForStaffVerify(staff.role, requiredRoles)) {
        res.status(403).json({
          error: `Peranan ${staff.role} tidak dibenarkan untuk pengesahan tindakan ini.`,
        });
        return;
      }
      res.json({ verified: true, staff });
    } catch (err) {
      res.status(401).json({
        error:
          err instanceof Error
            ? err.message
            : 'Pengesahan kelayakan staf gagal.',
      });
    }
  });

  app.get('/api/db', requireAuth, async (_req, res) => {
    try {
      const db = await readServerDb();
      res.json({
        db: sanitizeDbForClient(db),
        serverRevision: db.serverRevision || 1,
        connectedCounters: wsClients.size,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Gagal membaca pangkalan data pelayan.',
      });
    }
  });

  app.put('/api/db', requireAuth, async (req, res) => {
    const authSession = (
      req as express.Request & { authSession: AuthSession }
    ).authSession;
    try {
      const { db: incomingDb, expectedRevision } = req.body as {
        db?: MtmsDatabase;
        expectedRevision?: number;
      };
      if (!incomingDb || !Array.isArray(incomingDb.patients)) {
        res.status(400).json({ error: 'Struktur pangkalan data tidak sah.' });
        return;
      }

      const { db: saved } = await commitClientDatabaseUpdate(
        incomingDb,
        authSession,
        expectedRevision,
      );

      broadcastDbSync(saved, authSession.fullName);

      res.json({
        db: sanitizeDbForClient(saved),
        serverRevision: saved.serverRevision || 1,
        connectedCounters: wsClients.size,
      });
    } catch (err) {
      const conflictErr = err as Error & {
        statusCode?: number;
        latestDb?: MtmsDatabase;
      };
      if (conflictErr.statusCode === 409 && conflictErr.latestDb) {
        res.status(409).json({
          error: conflictErr.message,
          db: sanitizeDbForClient(conflictErr.latestDb),
          serverRevision: conflictErr.latestDb.serverRevision || 1,
        });
        return;
      }
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Gagal menyimpan perubahan ke pelayan.',
      });
    }
  });

  app.get('/api/db/backups', requireAuth, async (req, res) => {
    const authSession = (
      req as express.Request & { authSession: AuthSession }
    ).authSession;
    if (authSession.role !== 'Admin') {
      res.status(403).json({ error: 'Hanya Admin boleh melihat sandaran pelayan.' });
      return;
    }
    try {
      const backups = await listServerBackups();
      res.json({ backups });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error ? err.message : 'Gagal menyenaraikan sandaran.',
      });
    }
  });

  app.post('/api/db/backup-snapshot', requireAuth, async (req, res) => {
    const authSession = (
      req as express.Request & { authSession: AuthSession }
    ).authSession;
    if (authSession.role !== 'Admin') {
      res.status(403).json({ error: 'Hanya Admin boleh mencipta snapshot.' });
      return;
    }
    try {
      const backup = await createManualServerBackup(authSession);
      res.json({ backup });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error ? err.message : 'Gagal mencipta snapshot pelayan.',
      });
    }
  });

  app.post('/api/db/restore-backup', requireAuth, async (req, res) => {
    const authSession = (
      req as express.Request & { authSession: AuthSession }
    ).authSession;
    if (authSession.role !== 'Admin') {
      res.status(403).json({ error: 'Hanya Admin boleh memulihkan sandaran.' });
      return;
    }
    try {
      const { filename } = req.body as { filename?: string };
      if (!filename) {
        res.status(400).json({ error: 'Nama fail sandaran diperlukan.' });
        return;
      }
      const restored = await restoreServerBackupByName(filename, authSession);
      broadcastDbSync(restored, authSession.fullName);
      res.json({
        db: sanitizeDbForClient(restored),
        serverRevision: restored.serverRevision || 1,
      });
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof Error
            ? err.message
            : 'Gagal memulihkan snapshot sandaran.',
      });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `MTMS Centralized Clinic Server listening on http://0.0.0.0:${PORT}`,
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start MTMS server:', err);
  process.exit(1);
});
