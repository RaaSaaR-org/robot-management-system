/**
 * @file NodeFileBrowser.tsx
 * @description Browse a directory on a storage node and fetch, checksum or cite its files (TASK-514)
 * @feature training
 */

import { memo, useCallback, useEffect, useState } from 'react';
import { ChevronRight, Copy, Download, File, Fingerprint, Folder, Link2 } from 'lucide-react';
import {
  Button,
  DataTable,
  EmptyState,
  Modal,
  toast,
  errorMessage,
  type DataTableColumn,
  type RowActionItem,
} from '@/shared/components/ui';
import { storageNodesApi } from '../../api/storageNodesApi';
import type { NodeDirEntry } from '../../types/storageNode.types';
import { formatBytes, formatRelative } from '../datasets/datasetFormat';

/** Above this a browser download would hold the whole file in memory; offer the API path instead. */
export const BROWSER_DOWNLOAD_LIMIT = 512 * 1024 * 1024;

export interface NodeFileBrowserProps {
  nodeId: string;
  /** `<root>/<rel>` to open at; null closes the browser. */
  path: string | null;
  onClose: () => void;
}

function join(path: string, name: string): string {
  return `${path.replace(/\/+$/, '')}/${name}`;
}

async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied`, { description: text });
  } catch {
    toast.info(what, { description: text, duration: null });
  }
}

export const NodeFileBrowser = memo(function NodeFileBrowser({ nodeId, path, onClose }: NodeFileBrowserProps) {
  const [current, setCurrent] = useState<string | null>(path);
  const [entries, setEntries] = useState<NodeDirEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setCurrent(path), [path]);

  const load = useCallback(async (dir: string, after?: string) => {
    setLoading(true);
    setError(null);
    try {
      const page = await storageNodesApi.browse(nodeId, dir, after);
      setEntries((prev) => (after ? [...prev, ...page.entries] : page.entries));
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(errorMessage(err));
      if (!after) setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [nodeId]);

  useEffect(() => {
    if (current) void load(current);
  }, [current, load]);

  const uriOf = (name?: string) => `dgx://${nodeId}/${name && current ? join(current, name) : current ?? ''}`;

  const download = async (entry: NodeDirEntry) => {
    if (!current) return;
    const filePath = join(current, entry.name);
    if ((entry.size ?? 0) > BROWSER_DOWNLOAD_LIMIT) {
      await copy(`/api${storageNodesApi.contentPath(nodeId, filePath)}`, 'Too large for the browser — API path');
      return;
    }
    const id = toast.info(`Fetching ${entry.name}`, { description: formatBytes(entry.size ?? 0), duration: null });
    try {
      const blob = await storageNodesApi.fetchFile(nodeId, filePath);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = entry.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast.dismiss(id);
    } catch (err) {
      toast.dismiss(id);
      toast.error(`Couldn't fetch ${entry.name}`, { description: errorMessage(err) });
    }
  };

  const checksum = async (entry: NodeDirEntry) => {
    if (!current) return;
    const id = toast.info(`Hashing ${entry.name} on ${nodeId}`, { duration: null });
    try {
      const { sha256 } = await storageNodesApi.checksum(nodeId, join(current, entry.name));
      toast.dismiss(id);
      await copy(sha256, 'SHA-256');
    } catch (err) {
      toast.dismiss(id);
      toast.error('Checksum failed', { description: errorMessage(err) });
    }
  };

  const columns: DataTableColumn<NodeDirEntry>[] = [
    {
      key: 'name',
      header: 'Name',
      cell: (entry) => (
        <span className="inline-flex items-center gap-2 min-w-0">
          {entry.type === 'dir' ? <Folder className="h-4 w-4 shrink-0 text-primary" aria-hidden /> : <File className="h-4 w-4 shrink-0 text-ink-tertiary" aria-hidden />}
          <span className="truncate">{entry.name}</span>
          {entry.link && <span className="text-xs text-ink-tertiary">link</span>}
          {entry.outside && <span className="text-xs text-signal-unknown">points outside the root</span>}
        </span>
      ),
    },
    { key: 'size', header: 'Size', align: 'right', cell: (entry) => (entry.type === 'file' ? formatBytes(entry.size ?? 0) : '—') },
    { key: 'mtime', header: 'Modified', hideBelow: 'sm', cell: (entry) => formatRelative(new Date(entry.mtime * 1000).toISOString()) },
  ];

  const rowActions = (entry: NodeDirEntry): RowActionItem[] => {
    const items: RowActionItem[] = [];
    if (entry.type === 'dir') items.push({ label: 'Open', icon: <Folder />, onSelect: () => current && setCurrent(join(current, entry.name)) });
    if (entry.type === 'file') {
      items.push({ label: 'Download', icon: <Download />, onSelect: () => void download(entry) });
      items.push({ label: 'SHA-256 (computed on the node)', icon: <Fingerprint />, onSelect: () => void checksum(entry) });
    }
    items.push({ label: 'Copy dgx:// URI', icon: <Link2 />, onSelect: () => void copy(uriOf(entry.name), 'URI') });
    return items;
  };

  const segments = (current ?? '').split('/').filter(Boolean);

  return (
    <Modal
      isOpen={path !== null}
      onClose={onClose}
      title={`Files on ${nodeId}`}
      description="Read from the node over SSH when you open them; nothing is copied to this server."
      size="xl"
      testId="node-file-browser"
      footer={(
        <>
          <Button variant="secondary" leftIcon={<Copy />} onClick={() => void copy(uriOf(), 'URI')}>Copy URI</Button>
          <Button onClick={onClose}>Done</Button>
        </>
      )}
    >
      <nav aria-label="Path" className="mb-3 flex flex-wrap items-center gap-1 text-sm">
        {segments.map((segment, i) => (
          <span key={`${segment}-${i}`} className="inline-flex items-center gap-1">
            {i > 0 && <ChevronRight className="h-3.5 w-3.5 text-ink-muted" aria-hidden />}
            <Button
              variant="ghost"
              size="sm"
              disabled={i === segments.length - 1}
              onClick={() => setCurrent(segments.slice(0, i + 1).join('/'))}
            >
              {segment}
            </Button>
          </span>
        ))}
      </nav>
      <DataTable
        columns={columns}
        rows={entries}
        getRowId={(entry) => entry.name}
        onRowClick={(entry) => {
          if (entry.type === 'dir' && current) setCurrent(join(current, entry.name));
          else if (entry.type === 'file') void download(entry);
        }}
        rowActions={rowActions}
        rowActionsLabel={(entry) => `Actions for ${entry.name}`}
        isLoading={loading && entries.length === 0}
        error={error ?? undefined}
        errorTitle="Couldn't list this directory"
        onRetry={() => current && void load(current)}
        empty={<EmptyState size="sm" title="Empty directory" description="Nothing here, or nothing this server may read." />}
        dense
        rowProps={(entry) => ({ 'data-testid': `node-entry-${entry.name}` })}
      />
      {nextCursor && current && (
        <div className="mt-3 flex justify-center">
          <Button variant="secondary" size="sm" isLoading={loading} onClick={() => void load(current, nextCursor)}>Load more</Button>
        </div>
      )}
    </Modal>
  );
});
