/**
 * @file StorageNodesPage.tsx
 * @description Storage nodes: datasets that stay on the GPU boxes (DGX) — found, registered, browsed and fetched over SSH (TASK-514)
 * @feature training
 */

import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FolderOpen, HardDrive, Link2, Play, RefreshCw, RotateCw, Server, Upload } from 'lucide-react';
import { DemoFeaturePlaceholder } from '@/components/demo/DemoFeaturePlaceholder';
import {
  Button,
  DataTable,
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  ProgressBar,
  StatRow,
  StatTile,
  StatusTag,
  toast,
  errorMessage,
  type DataTableColumn,
  type RowActionItem,
} from '@/shared/components/ui';
import { storageNodesApi } from '../api/storageNodesApi';
import { NodeFileBrowser } from '../components/storage/NodeFileBrowser';
import { formatBytes, formatCount, formatRelative } from '../components/datasets/datasetFormat';
import type { DiscoveredDataset, NodeScan, StorageNode, StorageNodesResponse } from '../types/storageNode.types';

type ScanState = { scan: NodeScan | null; loading: boolean; error: string | null };

/** How soon the page asks again about a node the server is still probing. */
const CHECKING_POLL_MS = 2000;

/** The reachability tag of a node: its last known state, or "Checking…" while the first probe runs. */
export function linkTag(node: StorageNode): { label: string; tone: 'success' | 'danger' | 'info' | 'neutral' } {
  if (node.link.state === 'online') return { label: 'Online', tone: 'success' };
  if (node.link.state === 'unreachable') return { label: 'Unreachable', tone: 'danger' };
  return node.checking ? { label: 'Checking…', tone: 'info' } : { label: 'Unknown', tone: 'neutral' };
}

/** The one word a dataset's row leads with: registered, needs a refresh, still being written, or not yet here. */
export function datasetState(d: DiscoveredDataset): { label: string; tone: 'success' | 'warning' | 'info' | 'neutral' } {
  if (d.registered?.stale) return { label: 'Numbers changed', tone: 'warning' };
  if (d.registered) return { label: 'Registered', tone: 'success' };
  if (d.kind === 'lerobot' && d.settled === false) return { label: 'Being written', tone: 'info' };
  if (d.kind === 'raw') return { label: 'Raw episodes', tone: 'neutral' };
  return { label: 'Not registered', tone: 'neutral' };
}

function kindLabel(d: DiscoveredDataset): string {
  return d.kind === 'lerobot' ? `LeRobot ${d.lerobot?.codebaseVersion ?? ''}`.trim() : 'Raw episodes';
}

function episodesLabel(d: DiscoveredDataset): string {
  if (d.kind === 'lerobot') return d.lerobot?.totalEpisodes !== undefined ? formatCount(d.lerobot.totalEpisodes) : '—';
  if (d.episodes === undefined) return '—';
  return d.episodesDone === d.episodes ? formatCount(d.episodes) : `${formatCount(d.episodesDone ?? 0)} / ${formatCount(d.episodes)}`;
}

export function StorageNodesPage() {
  if (import.meta.env.VITE_DEMO_MODE === 'true') {
    return (
      <DemoFeaturePlaceholder
        featureName="Storage nodes"
        icon={<HardDrive className="w-12 h-12" />}
        description="Keep datasets on your GPU boxes and reach them from here: find, register, browse and download over SSH, with nothing copied to the control plane."
        capabilities={[
          'Scan each DGX for LeRobot datasets and raw episode sets',
          'Register a dataset in place — training keeps reading local disk',
          'Browse and download files, checksums computed on the node',
          'Several nodes side by side; an offline node never blocks the rest',
        ]}
        docsSlug="dgx-dataset-storage"
      />
    );
  }
  return <StorageNodesHub />;
}

function StorageNodesHub() {
  const [data, setData] = useState<StorageNodesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scans, setScans] = useState<Record<string, ScanState>>({});
  const [browser, setBrowser] = useState<{ nodeId: string; path: string } | null>(null);

  const loadScan = useCallback(async (nodeId: string, refresh = false) => {
    setScans((prev) => ({ ...prev, [nodeId]: { scan: prev[nodeId]?.scan ?? null, loading: true, error: null } }));
    try {
      const scan = refresh ? await storageNodesApi.scan(nodeId) : await storageNodesApi.listDatasets(nodeId);
      setScans((prev) => ({ ...prev, [nodeId]: { scan, loading: false, error: null } }));
    } catch (err) {
      setScans((prev) => ({ ...prev, [nodeId]: { scan: prev[nodeId]?.scan ?? null, loading: false, error: errorMessage(err) } }));
    }
  }, []);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const response = await storageNodesApi.listNodes(refresh);
      setData(response);
      for (const node of response.nodes) void loadScan(node.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [loadScan]);

  useEffect(() => {
    void load();
  }, [load]);

  const nodes = useMemo(() => data?.nodes ?? [], [data]);

  // The server answers within a couple of seconds and marks a node whose probe
  // is still running as `checking`; ask again until every node has an answer.
  const checking = nodes.some((n) => n.checking);
  useEffect(() => {
    if (!checking) return;
    const timer = setTimeout(() => {
      storageNodesApi.listNodes().then(setData).catch(() => { /* the next load says why */ });
    }, CHECKING_POLL_MS);
    return () => clearTimeout(timer);
  }, [checking, data]);
  const online = nodes.filter((n) => n.link.state === 'online').length;
  const free = nodes.reduce((sum, n) => sum + (n.probe?.roots ?? []).reduce((s, r) => Math.max(s, r.freeBytes ?? 0), 0), 0);
  const found = Object.values(scans).flatMap((s) => s.scan?.datasets ?? []);
  const lerobot = found.filter((d) => d.kind === 'lerobot');

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Build"
        title="Storage nodes"
        description="Datasets stay on the GPU boxes that train on them. Find, register, browse and download them here — read over SSH when you open them, never copied to this server."
        back={{ to: '/datasets', label: 'Datasets' }}
        actions={(
          <Button variant="secondary" leftIcon={<RefreshCw />} isLoading={loading} onClick={() => void load(true)}>
            Refresh
          </Button>
        )}
      />

      <StatRow columns={4}>
        <StatTile label="Nodes online" value={data ? `${online} / ${nodes.length}` : '—'} icon={<Server />} isLoading={loading && !data} data-testid="stat-nodes-online" />
        <StatTile label="Free space" value={data ? formatBytes(free) : '—'} hint="largest root per node" icon={<HardDrive />} isLoading={loading && !data} />
        <StatTile label="LeRobot datasets" value={formatCount(lerobot.length)} isLoading={loading && !data} />
        <StatTile label="Registered" value={formatCount(lerobot.filter((d) => d.registered).length)} isLoading={loading && !data} />
      </StatRow>

      {error && <ErrorState title="Couldn't load the storage nodes" message={error} onRetry={() => void load()} />}

      {data && data.configErrors.length > 0 && (
        <Panel>
          <Panel.Header title="Configuration problems" description="These entries of the node list were skipped." />
          <Panel.Body>
            <ul className="list-disc pl-5 text-sm text-ink-secondary space-y-1">
              {data.configErrors.map((e) => <li key={e}>{e}</li>)}
            </ul>
          </Panel.Body>
        </Panel>
      )}

      {data && nodes.length === 0 && (
        <EmptyState
          icon={<HardDrive className="h-10 w-10" />}
          title="No storage nodes configured"
          description="Declare your DGX boxes in the server's STORAGE_NODES_FILE (ssh host alias + the directories to read). See docs/dgx-dataset-storage.md."
        />
      )}

      {nodes.map((node) => (
        <NodePanel
          key={node.id}
          node={node}
          state={scans[node.id] ?? { scan: null, loading: true, error: null }}
          onScan={() => void loadScan(node.id, true)}
          onRegistered={() => void loadScan(node.id)}
          onBrowse={(path) => setBrowser({ nodeId: node.id, path })}
        />
      ))}

      <NodeFileBrowser nodeId={browser?.nodeId ?? ''} path={browser?.path ?? null} onClose={() => setBrowser(null)} />
    </div>
  );
}

interface NodePanelProps {
  node: StorageNode;
  state: ScanState;
  onScan: () => void;
  onRegistered: () => void;
  onBrowse: (path: string) => void;
}

const NodePanel = memo(function NodePanel({ node, state, onScan, onRegistered, onBrowse }: NodePanelProps) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const link = linkTag(node);

  const register = async (d: DiscoveredDataset) => {
    setBusy(d.path);
    try {
      const result = await storageNodesApi.register(node.id, { path: d.path });
      if (result.created) toast.success('Dataset registered', { description: `${d.name} — files stay on ${node.label}` });
      else if (result.updated) toast.success('Numbers refreshed', { description: d.name });
      else toast.info('Already registered', { description: d.name });
      onRegistered();
    } catch (err) {
      toast.error(`Couldn't register ${d.name}`, { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const copyUri = async (uri: string) => {
    try {
      await navigator.clipboard.writeText(uri);
      toast.success('URI copied', { description: uri });
    } catch {
      toast.info('URI', { description: uri, duration: null });
    }
  };

  const columns: DataTableColumn<DiscoveredDataset>[] = [
    {
      key: 'name',
      header: 'Dataset',
      sortable: true,
      sortValue: (d) => d.path,
      cell: (d) => (
        <div className="min-w-0">
          <div className="truncate text-ink-primary">{d.registered?.name ?? d.name}</div>
          <div className="truncate font-mono text-xs text-ink-tertiary">{d.path}</div>
        </div>
      ),
    },
    { key: 'kind', header: 'Kind', hideBelow: 'md', cell: kindLabel },
    { key: 'episodes', header: 'Episodes', align: 'right', cell: episodesLabel },
    { key: 'frames', header: 'Frames', align: 'right', hideBelow: 'lg', cell: (d) => (d.lerobot?.totalFrames !== undefined ? formatCount(d.lerobot.totalFrames) : '—') },
    {
      key: 'size',
      header: 'Size',
      align: 'right',
      sortable: true,
      sortValue: (d) => d.sizeBytes ?? -1,
      cell: (d) => (d.sizeBytes === null ? (d.sizePartial ? 'counting…' : '—') : formatBytes(d.sizeBytes)),
    },
    { key: 'modified', header: 'Modified', hideBelow: 'md', sortable: true, sortValue: (d) => d.modifiedAt, cell: (d) => formatRelative(d.modifiedAt) },
    {
      key: 'state',
      header: 'Status',
      cell: (d) => {
        const s = datasetState(d);
        return <StatusTag tone={s.tone} size="sm">{s.label}</StatusTag>;
      },
    },
  ];

  const rowActions = (d: DiscoveredDataset): RowActionItem[] => {
    const items: RowActionItem[] = [];
    if (d.registered) {
      items.push({ label: 'Open episodes', icon: <Play />, onSelect: () => navigate(`/datasets/${encodeURIComponent(d.registered!.datasetId)}/episodes`) });
    }
    if (d.kind === 'lerobot') {
      items.push({
        label: d.registered ? 'Refresh numbers' : 'Register dataset',
        icon: d.registered ? <RotateCw /> : <Upload />,
        disabled: busy === d.path || !!d.problem,
        onSelect: () => void register(d),
        testId: `register-${d.name}`,
      });
    }
    items.push({ label: 'Browse files', icon: <FolderOpen />, onSelect: () => onBrowse(d.path) });
    items.push({ label: 'Copy dgx:// URI', icon: <Link2 />, onSelect: () => void copyUri(d.uri) });
    return items;
  };

  const roots = node.probe?.roots ?? [];
  const description = [
    `ssh ${node.sshHost}`,
    node.probe ? `${node.probe.hostname} · ${node.probe.machine}` : null,
    state.scan ? `scanned ${formatRelative(state.scan.scannedAt)}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <Panel padding="none" data-testid={`storage-node-${node.id}`}>
      <Panel.Header
        title={node.label}
        description={description}
        actions={(
          <>
            <StatusTag tone={link.tone} dot>
              {link.label}
            </StatusTag>
            <Button variant="secondary" size="sm" leftIcon={<RefreshCw />} isLoading={state.loading} onClick={onScan}>
              Scan now
            </Button>
          </>
        )}
      />
      {node.link.state === 'unreachable' && node.link.lastError && (
        <p className="px-5 pb-3 text-sm text-signal-stopped" role="status">
          Not reachable: {node.link.lastError}. Registered datasets stay listed; their files come back when the node does.
        </p>
      )}
      {roots.length > 0 && (
        <div className="grid gap-3 px-5 pb-4 sm:grid-cols-2">
          {roots.map((root) => {
            const total = root.totalBytes ?? 0;
            const used = total - (root.freeBytes ?? 0);
            return (
              <div key={root.name} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-sm">
                  <button type="button" className="truncate text-left text-ink-primary hover:underline" onClick={() => onBrowse(root.name)}>
                    {root.name} <span className="font-mono text-xs text-ink-tertiary">{root.path}</span>
                  </button>
                  <span className="shrink-0 text-ink-secondary">
                    {root.exists ? `${formatBytes(root.freeBytes ?? 0)} free of ${formatBytes(total)}` : 'missing'}
                  </span>
                </div>
                {root.exists && total > 0 && <ProgressBar value={used} max={total} size="sm" label={`${root.name} used`} />}
              </div>
            );
          })}
        </div>
      )}
      <DataTable
        columns={columns}
        rows={state.scan?.datasets ?? []}
        getRowId={(d) => d.uri}
        rowActions={rowActions}
        rowActionsLabel={(d) => `Actions for ${d.name}`}
        onRowClick={(d) => (d.registered ? navigate(`/datasets/${encodeURIComponent(d.registered.datasetId)}/episodes`) : onBrowse(d.path))}
        isLoading={state.loading && !state.scan}
        error={state.error && !state.scan ? state.error : undefined}
        errorTitle="Couldn't scan this node"
        onRetry={onScan}
        empty={<EmptyState size="sm" title="No datasets found" description={`Nothing dataset-shaped under ${node.scan.map((s) => s.path).join(', ')}.`} />}
        defaultSort={{ key: 'name', direction: 'asc' }}
        rowProps={(d) => ({ 'data-testid': `node-dataset-${d.name}` })}
      />
    </Panel>
  );
});
