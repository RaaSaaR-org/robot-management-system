/**
 * @file FrameViewer.test.tsx
 * @description Sim frames load through the authenticated API client, not a bare <img src>
 * @feature simulation
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';
import { simulationApi } from '../../api/simulationApi';
import { FrameViewer } from '../FrameViewer';
import type { SimJob } from '../../types';

const job = {
  jobId: 'run-1',
  frames: [
    { episode: 0, step: 0, file: 'u000.jpg' },
    { episode: 1, step: 0, file: 'u001.jpg' },
  ],
} as unknown as SimJob;

describe('FrameViewer', () => {
  beforeEach(() => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
  });

  it('shows the frame from an object URL fetched with the API client', async () => {
    const fetchFrameUrl = vi.spyOn(simulationApi, 'fetchFrameUrl').mockResolvedValue('blob:frame-0');

    renderWithProviders(<FrameViewer job={job} />);

    const img = await screen.findByRole('img', { name: 'Episode 0, step 0' });
    expect(img).toHaveAttribute('src', 'blob:frame-0');
    expect(fetchFrameUrl).toHaveBeenCalledWith('run-1', 'u000.jpg');
  });

  it('shows a placeholder, not a broken image, when the frame cannot be fetched', async () => {
    vi.spyOn(simulationApi, 'fetchFrameUrl').mockRejectedValue(new Error('401'));

    renderWithProviders(<FrameViewer job={job} />);

    await waitFor(() => expect(screen.getByLabelText('Episode 0, step 0')).toBeInTheDocument());
    expect(screen.queryByRole('img', { name: 'Episode 0, step 0' })).toBeNull();
  });
});
