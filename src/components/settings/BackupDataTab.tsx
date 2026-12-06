import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Database,
  Download,
  HardDrive,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import { useAppContext } from '../../context/AppContext';
import { useAuth } from '../../hooks/useAuth';
import { useToast } from '../../hooks/useToast';
import { apiClient } from '../../services/apiClient';
import {
  exportDatabaseJson,
  importDatabaseJson,
  loadComprehensiveDemoData,
  runSystemIntegrityCheck,
  type IntegrityCheckItem,
} from '../../services/backupService';
import type { MtmsDatabase } from '../../types';
import { formatTimestampMY } from '../../utils/dateFormatters';
import { ConfirmModal } from '../common/ConfirmModal';
import { SystemIntegrityModal } from '../common/SystemIntegrityModal';

interface ServerSnapshotMeta {
  filename: string;
  sizeBytes: number;
  updatedAt: string;
}

export const BackupDataTab: React.FC = () => {
  const { db, replaceDb } = useAppContext();
  const { session } = useAuth();
  const { showToast } = useToast();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [confirmDemoOpen, setConfirmDemoOpen] = useState(false);
  const [integrityOpen, setIntegrityOpen] = useState(false);
  const [integrityResults, setIntegrityResults] = useState<
    IntegrityCheckItem[]
  >([]);

  const [snapshots, setSnapshots] = useState<ServerSnapshotMeta[]>([]);
  const [loadingSnapshots, setLoadingSnapshots] = useState(false);
  const [creatingSnapshot, setCreatingSnapshot] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);

  const isAdmin = session?.role === 'Admin';

  const fetchSnapshots = useCallback(async () => {
    setLoadingSnapshots(true);
    try {
      const res = await apiClient.get<{ backups: ServerSnapshotMeta[] }>(
        '/db/backups',
      );
      setSnapshots(res.backups || []);
    } catch {
      setSnapshots([]);
    } finally {
      setLoadingSnapshots(false);
    }
  }, []);

  useEffect(() => {
    fetchSnapshots();
  }, [fetchSnapshots]);

  const handleLoadDemo = () => {
    const nextDb = loadComprehensiveDemoData(db, session);
    replaceDb(nextDb);
    setConfirmDemoOpen(false);
    showToast(
      'success',
      'Data Demo Berjaya Dimuatkan',
      '6 pesakit demo (termasuk 3/4/5+ hari tertinggal, 120mg preskripsi tamat, DBB, Lejar, Saringan & Insiden) sedia diuji.',
    );
  };

  const handleExport = () => {
    const nextDb = exportDatabaseJson(db, session);
    replaceDb(nextDb);
    showToast(
      'success',
      'Sandaran JSON Dieksport',
      'Fail sandaran telah dimuat turun ke peranti anda.',
    );
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = importDatabaseJson(text, session);
      replaceDb(imported);
      showToast(
        'success',
        'Sandaran JSON Diimport',
        `${imported.patients.length} rekod pesakit berjaya dipulihkan ke pelayan klinik.`,
      );
    } catch (err) {
      showToast(
        'error',
        'Gagal Mengimport Fail',
        err instanceof Error ? err.message : 'Format JSON tidak sah.',
      );
    } finally {
      e.target.value = '';
    }
  };

  const handleIntegrityCheck = () => {
    setIntegrityResults(runSystemIntegrityCheck(db));
    setIntegrityOpen(true);
  };

  const handleCreateSnapshot = async () => {
    setCreatingSnapshot(true);
    try {
      const res = await apiClient.post<{
        ok: boolean;
        filename: string;
        sizeBytes: number;
      }>('/db/backup-snapshot', {});
      showToast(
        'success',
        'Snapshot Pelayan Dicipta',
        `Fail ${res.filename} (${Math.round(res.sizeBytes / 1024)} KB) telah disimpan di pelayan klinik.`,
      );
      await fetchSnapshots();
    } catch (err) {
      showToast(
        'error',
        'Gagal Mencipta Snapshot',
        err instanceof Error ? err.message : 'Hanya Admin boleh mencipta snapshot.',
      );
    } finally {
      setCreatingSnapshot(false);
    }
  };

  const handleConfirmRestoreSnapshot = async () => {
    if (!restoreTarget) return;
    try {
      const res = await apiClient.post<{
        ok: boolean;
        db: MtmsDatabase;
        revision: number;
      }>('/db/restore-backup', { filename: restoreTarget });
      replaceDb(res.db);
      showToast(
        'success',
        'Snapshot Pelayan Dipulihkan',
        `Pangkalan data klinik telah dipulihkan daripada ${restoreTarget} dan disegerakkan ke semua kaunter.`,
      );
      setRestoreTarget(null);
      await fetchSnapshots();
    } catch (err) {
      showToast(
        'error',
        'Gagal Memulihkan Snapshot',
        err instanceof Error ? err.message : 'Ralat pemulihan snapshot pelayan.',
      );
    }
  };

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-[#E2E8F0] bg-white p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2.5">
              <Sparkles className="h-5 w-5 text-[#0F766E]" />
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Muat Data Demo Klinikal (Lengkap Fasa 1–4)
              </h3>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              Muatkan 6 profil pesakit demo meliputi kes aktif layak DBB, tertinggal 3 hari (80mg → 40mg), tertinggal 4 hari, tertinggal ≥5 hari, dos tinggi 120mg dengan preskripsi tamat &amp; EKG overdue, lejar psikotropik, saringan 5-Strip/LFT, dan insiden Lampiran 26.
            </p>
          </div>
          <div className="mt-4">
            <button
              type="button"
              onClick={() => setConfirmDemoOpen(true)}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#0F766E] px-4 py-2 text-xs font-medium text-white hover:bg-[#115E59]"
            >
              <Database className="h-4 w-4" />
              <span>Muat Data Demo (6 Pesakit)</span>
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-[#E2E8F0] bg-white p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="h-5 w-5 text-[#4F46E5]" />
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Semakan Integriti Sistem &amp; Lejar
              </h3>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              Sahkan keseimbangan baki Lejar Psikotropik (MASUK + PELARASAN_BATAL − KELUAR), akaun Admin aktif, kesahihan rujukan pendispensan serta storan berpusat pelayan klinik.
            </p>
          </div>
          <div className="mt-4">
            <button
              type="button"
              onClick={handleIntegrityCheck}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50"
            >
              <ShieldCheck className="h-4 w-4 text-[#4F46E5]" />
              <span>Semakan Integriti Sistem</span>
            </button>
          </div>
        </div>
      </div>

      {/* Sandaran Automatik Pelayan Berpusat */}
      <div className="rounded-xl border border-[#E2E8F0] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E2E8F0] pb-3">
          <div>
            <div className="flex items-center gap-2">
              <HardDrive className="h-4 w-4 text-[#0F766E]" />
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Sandaran Automatik Pelayan (Server Snapshots)
              </h3>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Pelayan menyimpan snapshot harian automatik (<span className="font-mono-tabular">mtms-auto-YYYY-MM-DD.json</span>) secara atomik bagi perlindungan kehilangan data merentasi kaunter.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={fetchSnapshots}
              disabled={loadingSnapshots}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingSnapshots ? 'animate-spin' : ''}`}
              />
              <span>Muat Semula</span>
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={handleCreateSnapshot}
                disabled={creatingSnapshot}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#0F766E] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#115E59] disabled:opacity-50"
              >
                <Database className="h-3.5 w-3.5" />
                <span>
                  {creatingSnapshot
                    ? 'Menyimpan...'
                    : 'Cipta Snapshot Sekarang'}
                </span>
              </button>
            )}
          </div>
        </div>

        {snapshots.length === 0 ? (
          <p className="py-6 text-center text-xs text-slate-500">
            Tiada snapshot pelayan ditemui lagi. Klik &ldquo;Cipta Snapshot Sekarang&rdquo; (Admin) atau tunggu kemas kini harian automatik.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E2E8F0] bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-3 py-2 font-medium">Nama Fail Snapshot</th>
                  <th className="px-3 py-2 font-medium">Saiz</th>
                  <th className="px-3 py-2 font-medium">Tarikh Kemaskini</th>
                  <th className="px-3 py-2 font-medium text-right">Tindakan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {snapshots.map((snap) => (
                  <tr key={snap.filename} className="hover:bg-slate-50">
                    <td className="px-3 py-2.5 font-mono-tabular font-semibold text-slate-900">
                      {snap.filename}
                    </td>
                    <td className="px-3 py-2.5 font-mono-tabular text-slate-600">
                      {(snap.sizeBytes / 1024).toFixed(1)} KB
                    </td>
                    <td className="px-3 py-2.5 font-mono-tabular text-slate-600">
                      {formatTimestampMY(snap.updatedAt)}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {isAdmin ? (
                        <button
                          type="button"
                          onClick={() => setRestoreTarget(snap.filename)}
                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-amber-300 bg-[#FFFBEB] px-2.5 py-1 text-[11px] font-semibold text-amber-950 hover:bg-amber-100"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>Pulihkan Snapshot</span>
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-400">
                          Admin Sahaja
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Sandaran JSON Manual */}
      <div className="rounded-xl border border-[#E2E8F0] bg-white p-5">
        <h3 className="font-display text-sm font-semibold text-slate-900">
          Sandaran &amp; Pemulihan Manual (JSON)
        </h3>
        <p className="mt-1 text-xs text-slate-500">
          Eksport keseluruhan pangkalan data klinik sebagai fail JSON untuk arkib luar tapak atau import semula ke pelayan berpusat.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleExport}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50"
          >
            <Download className="h-4 w-4 text-[#0F766E]" />
            <span>Eksport Sandaran (JSON)</span>
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50"
          >
            <Upload className="h-4 w-4 text-slate-600" />
            <span>Import Sandaran (JSON)</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            onChange={handleImportFile}
            className="hidden"
          />
        </div>
      </div>

      <ConfirmModal
        open={confirmDemoOpen}
        title="Muatkan Set Data Demo Lengkap?"
        description="Tindakan ini akan menggantikan senarai pesakit, pendispensan, lejar dan saringan semasa dengan data demo rasmi Fasa 1–4. Tetapan fasiliti dan akaun Admin sedia ada akan dikekalkan."
        confirmLabel="Ya, Muat Data Demo"
        variant="warning"
        onConfirm={handleLoadDemo}
        onCancel={() => setConfirmDemoOpen(false)}
      />

      <ConfirmModal
        open={restoreTarget !== null}
        title="Pulihkan Snapshot Pelayan?"
        description={`Tindakan ini akan memulihkan keseluruhan pangkalan data klinik daripada "${restoreTarget || ''}" dan menyegerakkan semua kaunter yang bersambung.`}
        confirmLabel="Ya, Pulihkan Sekarang"
        variant="warning"
        onConfirm={handleConfirmRestoreSnapshot}
        onCancel={() => setRestoreTarget(null)}
      />

      <SystemIntegrityModal
        open={integrityOpen}
        checks={integrityResults}
        onClose={() => setIntegrityOpen(false)}
      />
    </div>
  );
};
