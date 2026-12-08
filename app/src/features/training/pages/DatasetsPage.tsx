/**
 * @file DatasetsPage.tsx
 * @description Dataset hub: list, filter, import, generate, publish and delete LeRobot datasets
 * @feature training
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  CloudUpload,
  Copy,
  Database,
  GitFork,
  HardDrive,
  Layers,
  Play,
  Plus,
  RotateCw,
  ScrollText,
  Sparkles,
  Trash2,
  Upload,
  Download,
} from 'lucide-react';
import { DemoFeaturePlaceholder } from '@/components/demo/DemoFeaturePlaceholder';
import {
  Button,
  DropdownMenu,
  LinkButton,
  NextStepBanner,
  PageHeader,
  Select,
  confirm,
  toast,
  type RowActionItem,
} from '@/shared/components/ui';
import { getErrorMessage } from '@/shared/utils';
import { useFeatures } from '@/shared/hooks/useFeatures';
import { useAuthStore, selectUserRole } from '@/features/auth/store/authStore';
import { DatasetList } from '../components/DatasetList';
import { DatasetUploadModal } from '../components/DatasetUploadModal';
import { HFDatasetBrowserModal } from '../components/HFDatasetBrowserModal';
import { PublishDatasetDialog } from '../components/PublishDatasetDialog';
import { GenerateSyntheticModal } from '../components/GenerateSyntheticModal';
import { CreateViewModal } from '../components/CreateViewModal';
import { TrainingJobWizard } from '../components/TrainingJobWizard';
import { CompatibilityModal } from '../components/datasets/CompatibilityModal';
import { formatDuration } from '../components/datasets/datasetFormat';
import { formatNumber } from '@/shared/utils/format';
import { datasetViewsApi, trainingApi } from '../api';
import { useDatasetsAutoFetch, useTrainingJobs } from '../hooks';
import { importToastId, useDatasetUploadStore, useImportJobsStore, useTrainingStore } from '../store';
import { isDatasetView } from '../types';
import type {
  CreateDatasetViewInput,
  Dataset,
  RobotType,
  SubmitSimRlJobInput,
  SubmitTrainingJobInput,
} from '../types';

type OpenModal = 'hf' | 'generate' | 'compat' | null;

/** "402 episodes (171,625 frames, 1h 35m of recording)" — what a delete takes away. */
export function describeDatasetSize(d: Pick<Dataset, 'demonstrationCount' | 'totalFrames' | 'totalDuration'>): string {
  const episodes = `${formatNumber(d.demonstrationCount)} episode${d.demonstrationCount === 1 ? '' : 's'}`;
  const frames = `${formatNumber(d.totalFrames)} frame${d.totalFrames === 1 ? '' : 's'}`;
  const duration = d.totalDuration > 0 ? `, ${formatDuration(d.totalDuration)} of recording` : '';
  return `${episodes} (${frames}${duration})`;
}

export function DatasetsPage() {
  if (import.meta.env.VITE_DEMO_MODE === 'true') {
    return (
      <DemoFeaturePlaceholder
        featureName="Dataset Hub"
        icon={<Database className="w-12 h-12" />}
        description="Manage and version your robot training datasets. Import from LeRobot, annotate episodes, and prepare data for training."
        capabilities={[
          'Browse and filter teleoperation episodes',
          'Import datasets from Hugging Face / LeRobot format',
          'Annotate and label robot trajectories',
          'Export datasets for training pipelines',
        ]}
        docsSlug="vla-integration-guide"
      />
    );
  }
  return <DatasetsHub />;
}

/**
 * Whether to offer the storage-nodes page (TASK-514): only when the server has
 * a node, and — with multi-tenancy on, where the server lets nobody else in —
 * only to a super-admin.
 */
function useStorageNodesOffered(): boolean {
  const { storageNodesConfigured, multiTenancyEnabled } = useFeatures();
  const role = useAuthStore(selectUserRole);
  return storageNodesConfigured && (!multiTenancyEnabled || role === 'super-admin');
}

function DatasetsHub() {
  const navigate = useNavigate();
  const storageNodesOffered = useStorageNodesOffered();
  const [modal, setModal] = useState<OpenModal>(null);
  const [pushDataset, setPushDataset] = useState<Dataset | null>(null);
  const [duplicateSource, setDuplicateSource] = useState<Dataset | null>(null);
  const [wizardMixture, setWizardMixture] = useState<string[] | null>(null);
  const [robotTypeId, setRobotTypeId] = useState('');
  const [robotTypes, setRobotTypes] = useState<RobotType[]>([]);

  const { datasets, isLoading, error, fetchDatasets, deleteDataset, retryImport } = useDatasetsAutoFetch();
  const { submitJob } = useTrainingJobs();
  const setDatasetFilters = useTrainingStore((state) => state.setDatasetFilters);

  // Real robot types from the server; the list filters on their ids.
  useEffect(() => {
    let cancelled = false;
    void trainingApi
      .listRobotTypes()
      .then((types) => { if (!cancelled) setRobotTypes(types); })
      .catch(() => { /* the filter stays on "All robot types" */ });
    return () => { cancelled = true; };
  }, []);

  const readyDatasets = useMemo(() => datasets.filter((d) => d.status === 'ready'), [datasets]);
  const refresh = useCallback(() => { void fetchDatasets(robotTypeId ? { robotTypeId } : undefined); }, [fetchDatasets, robotTypeId]);

  const changeRobotType = (value: string) => {
    setRobotTypeId(value);
    const filters = { robotTypeId: value || undefined };
    setDatasetFilters(filters);
    void fetchDatasets(filters);
  };

  const askDelete = async (d: Dataset) => {
    const view = isDatasetView(d);
    const ok = await confirm({
      title: `Delete “${d.name}”?`,
      description: view
        ? `The view “${d.name}” is removed. The dataset it selects from is kept.`
        : `“${d.name}” and its ${describeDatasetSize(d)} are removed for good — this cannot be undone. Training jobs that used it keep their results.`,
      confirmLabel: view ? 'Delete view' : 'Delete dataset',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await deleteDataset(d.id);
      toast.success(view ? 'View deleted' : 'Dataset deleted', { description: d.name });
    } catch (err) {
      toast.error(`Couldn't delete ${view ? 'view' : 'dataset'}`, { description: getErrorMessage(err, d.name) });
    }
  };

  const openUpload = useDatasetUploadStore((state) => state.openDialog);
  const trackImport = useImportJobsStore((state) => state.track);
  const showImport = useImportJobsStore((state) => state.show);
  const followImport = useImportJobsStore((state) => state.follow);

  // A Hub import this browser is not following yet — started in another tab,
  // or before localStorage was cleared — is followed quietly, so its row shows
  // a live bar rather than a bare "Importing" (#370).
  useEffect(() => {
    for (const d of datasets) {
      if (d.huggingFaceRepoId && (d.status === 'importing' || d.status === 'validating')) {
        followImport(d.id, d.huggingFaceRepoId, { revision: d.sourceRevision, lerobotVersion: d.lerobotVersion });
      }
    }
  }, [datasets, followImport]);

  const retry = async (d: Dataset) => {
    try {
      await retryImport(d.id);
      // Followed in the background like a fresh import (TASK-352).
      trackImport(d.id, d.huggingFaceRepoId ?? d.name, { revision: d.sourceRevision, lerobotVersion: d.lerobotVersion });
      toast.info('Import restarted in the background', {
        id: importToastId(d.id),
        description: d.name,
        action: { label: 'Show progress', onClick: () => showImport(d.id, d.name) },
      });
    } catch (err) {
      toast.error("Couldn't restart the import", { description: getErrorMessage(err, d.name) });
    }
  };

  const duplicate = (view: Dataset) => {
    if (!view.parentDatasetId || !view.selection) {
      toast.error("Couldn't duplicate view", {
        description: `"${view.name}" does not carry the selection it was built from — open its parent dataset to fork it again.`,
      });
      return;
    }
    setDuplicateSource(view);
  };

  const rowActions = (d: Dataset): RowActionItem[] => {
    const ready = d.status === 'ready';
    const frozen = isDatasetView(d) && !!d.frozenAt;
    const items: RowActionItem[] = [];
    if (ready) {
      items.push(
        { label: 'Open episodes', icon: <Play />, onSelect: () => navigate(`/datasets/${d.id}/episodes`) },
        { label: 'Train a model', icon: <Layers />, onSelect: () => setWizardMixture([d.id]) },
        frozen
          ? { label: 'Duplicate view', icon: <Copy />, onSelect: () => duplicate(d) }
          // A view is made from episodes ticked on the episodes page, so that is
          // where this goes — and what it says (TASK-486).
          : { label: 'Select episodes for a view', icon: <GitFork />, onSelect: () => navigate(`/datasets/${d.id}/episodes`) },
        { label: 'Publish to Hugging Face', icon: <CloudUpload />, onSelect: () => setPushDataset(d) },
      );
    }
    if (d.status === 'failed' && d.huggingFaceRepoId) {
      items.push({ label: 'Retry import', icon: <RotateCw />, onSelect: () => void retry(d) });
    }
    // Kept on a ready dataset too: what the import did is still worth reading
    // after it finished (TASK-486).
    if (d.huggingFaceRepoId) {
      items.push({
        label: 'Import log',
        icon: <ScrollText />,
        onSelect: () => showImport(d.id, d.huggingFaceRepoId ?? d.name),
      });
    }
    if (!frozen) {
      items.push({
        label: 'Delete',
        icon: <Trash2 />,
        tone: 'danger',
        // Always under its own rule, never directly below "Publish".
        separatorBefore: items.length > 0,
        onSelect: () => void askDelete(d),
      });
    }
    return items;
  };

  const submitWizard = useCallback(
    async (input: SubmitTrainingJobInput | SubmitSimRlJobInput) => {
      await submitJob(input);
      setWizardMixture(null);
      toast.success('Training job created');
      navigate('/training');
    },
    [submitJob, navigate],
  );

  const duplicateParent = useMemo(
    () => datasets.find((d) => d.id === duplicateSource?.parentDatasetId) ?? duplicateSource?.parent ?? null,
    [datasets, duplicateSource],
  );

  const createDuplicate = useCallback(
    async (input: CreateDatasetViewInput) => {
      const parentId = duplicateSource?.parentDatasetId;
      if (!parentId) throw new Error('No parent dataset to fork');
      const created = await datasetViewsApi.createView(parentId, input);
      toast.success('View created', { description: input.name });
      refresh();
      return created;
    },
    [duplicateSource, refresh],
  );

  const newMenu = (
    <DropdownMenu
      label="New dataset"
      trigger={<Button leftIcon={<Plus className="h-4 w-4" />} rightIcon={<ChevronDown className="h-4 w-4" />}>New dataset</Button>}
      items={[
        { label: 'Upload a folder', icon: <Upload />, onSelect: openUpload },
        { label: 'Import from Hugging Face', icon: <Download />, onSelect: () => setModal('hf') },
        { label: 'Generate synthetic', icon: <Sparkles />, onSelect: () => setModal('generate') },
        { label: 'Check compatibility', icon: <Layers />, separatorBefore: true, onSelect: () => setModal('compat') },
      ]}
    />
  );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow="Build"
        title="Datasets"
        description="LeRobot datasets you collected, imported or generated — the input to training."
        actions={(
          <>
            {storageNodesOffered && (
              <LinkButton to="/datasets/storage" variant="secondary" leftIcon={<HardDrive className="h-4 w-4" />}>
                Storage nodes
              </LinkButton>
            )}
            {newMenu}
          </>
        )}
      />

      <DatasetList
        datasets={datasets}
        isLoading={isLoading}
        error={error}
        onRetry={refresh}
        robotTypes={robotTypes}
        onSelect={(d) => navigate(`/datasets/${d.id}/episodes`)}
        rowActions={rowActions}
        filtersActive={!!robotTypeId}
        onClearFilters={() => changeRobotType('')}
        emptyAction={newMenu}
        extraFilters={
          robotTypes.length > 0 && (
            <Select
              aria-label="Robot type"
              fullWidth={false}
              className="w-48"
              placeholder="All robot types"
              options={robotTypes.map((t) => ({ value: t.id, label: t.name }))}
              value={robotTypeId}
              onChange={(e) => changeRobotType(e.target.value)}
            />
          )
        }
      />

      {readyDatasets.length > 0 && (
        <NextStepBanner
          variant="subtle"
          title="Train a policy"
          description={`${readyDatasets.length} dataset${readyDatasets.length === 1 ? ' is' : 's are'} ready to train on.`}
          ctaLabel="Open training"
          ctaHref="/training"
        />
      )}

      {/* Opened from the store, so the top-bar upload chip can bring it back (TASK-481). */}
      <DatasetUploadModal robotTypes={robotTypes} />
      <HFDatasetBrowserModal isOpen={modal === 'hf'} onClose={() => setModal(null)} onSuccess={refresh} existingDatasets={datasets} />
      <GenerateSyntheticModal
        isOpen={modal === 'generate'}
        onClose={() => setModal(null)}
        onSuccess={refresh}
        onViewDataset={(id) => navigate(`/datasets/${id}/episodes`)}
      />
      <CompatibilityModal
        isOpen={modal === 'compat'}
        onClose={() => setModal(null)}
        datasets={readyDatasets}
        onContinue={(ids) => { setModal(null); setWizardMixture(ids); }}
      />
      {pushDataset && (
        <PublishDatasetDialog
          isOpen
          onClose={() => setPushDataset(null)}
          onPublished={() => refresh()}
          datasetId={pushDataset.id}
          datasetName={pushDataset.name}
        />
      )}
      <TrainingJobWizard
        isOpen={wizardMixture !== null}
        onClose={() => setWizardMixture(null)}
        onSubmit={submitWizard}
        datasets={datasets}
        initialMixture={(wizardMixture ?? []).map((datasetId) => ({ datasetId, weight: 1 }))}
      />
      {duplicateSource?.selection && (
        <CreateViewModal
          isOpen
          onClose={() => setDuplicateSource(null)}
          parentName={duplicateParent?.name ?? 'the parent dataset'}
          parentEpisodeCount={duplicateParent?.demonstrationCount ?? duplicateSource.selection.episodes.length}
          duplicateOf={{ name: duplicateSource.name, selection: duplicateSource.selection }}
          onCreate={createDuplicate}
        />
      )}
    </div>
  );
}
