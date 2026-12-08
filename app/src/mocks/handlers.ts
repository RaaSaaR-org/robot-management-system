/**
 * @file handlers.ts
 * @description MSW request handlers for API mocking in tests and demo mode
 * @feature mocks
 */

import { http, HttpResponse } from 'msw';
import { MOCK_USER } from './mockData';
import {
  DEMO_ROBOTS,
  DEMO_H1_TELEMETRY,
  DEMO_ALERTS,
} from './demoData';
import {
  DEMO_MARKETPLACE_LISTINGS,
  DEMO_MARKETPLACE_CREDIT_BALANCE,
  DEMO_MY_PURCHASES,
  DEMO_MY_LISTINGS,
  withoutReviews,
} from './marketplaceDemoData';
import { createDemoAgentState, createDemoScene } from './agentModeDemoData';
import { socialDemoHandlers } from './socialDemoHandlers';
import { experimentsDemoHandlers } from './experimentsDemoHandlers';
import { readinessDemoHandlers } from './readinessDemoHandlers';
import { teleopTakesDemoHandlers } from './teleopTakesDemoHandlers';
import { cameraDemoHandlers } from './cameraDemoHandlers';
import { liveSessionDemoHandlers } from './liveSessionDemoHandlers';
import type { AgentModeState } from '@/features/agentmode/types/agentmode.types';
import type { FleetSafetyStatus, RobotSafetyStatus } from '@/features/safety/types/safety.types';
import type { UserSettings } from '@/features/settings/types/settings.types';
import type { Organization } from '@/features/organizations/types/organizations.types';
import type {
  MarketplaceListing,
  MarketplacePurchase,
  MarketplaceReview,
  MarketplaceLicenseTier,
  CreateListingInput,
  SubmitReviewInput,
} from '@/features/contributions/types/marketplace.types';

export const handlers = [
  // Comments and ratings (TASK-241)
  ...socialDemoHandlers,
  // The experiment loop (TASK-242)
  ...experimentsDemoHandlers,
  ...readinessDemoHandlers,
  // The headset's live-session entry: sessions made in this page load (TASK-412)
  ...liveSessionDemoHandlers,
  // Explicit takes on one demo recording session (TASK-410)
  ...teleopTakesDemoHandlers,
  // A pinned camera list for one robot, for the Head + wrists session (TASK-441)
  ...cameraDemoHandlers,

  // ========================================================================
  // Health
  // ========================================================================

  http.get('/api/health', () => {
    return HttpResponse.json({ status: 'ok', timestamp: new Date().toISOString() });
  }),

  // ========================================================================
  // Auth
  // ========================================================================

  http.get('/api/auth/me', () => {
    return HttpResponse.json(MOCK_USER);
  }),

  http.post('/api/auth/login', () => {
    return HttpResponse.json({ token: 'demo-token', refreshToken: 'demo-refresh' });
  }),

  http.post('/api/auth/refresh', () => {
    return HttpResponse.json({ token: 'demo-token' });
  }),

  // ========================================================================
  // Robots
  // ========================================================================

  http.get('/api/robots/stats', () => {
    return HttpResponse.json({
      total: 5,
      online: 2,
      busy: 1,
      charging: 1,
      offline: 1,
      error: 0,
    });
  }),

  http.get('/api/robots', () => {
    return HttpResponse.json({
      robots: DEMO_ROBOTS,
      pagination: {
        page: 1,
        pageSize: DEMO_ROBOTS.length,
        total: DEMO_ROBOTS.length,
        totalPages: 1,
      },
    });
  }),

  http.get('/api/robots/:id/telemetry', ({ params }) => {
    if (params.id === 'demo-h1-001') {
      return HttpResponse.json(DEMO_H1_TELEMETRY);
    }
    return HttpResponse.json({
      robotId: params.id,
      batteryLevel: 50,
      cpuUsage: 30,
      memoryUsage: 45,
      temperature: 35,
      sensors: {},
      timestamp: new Date().toISOString(),
    });
  }),

  http.get('/api/robots/:id/commands', () => {
    return HttpResponse.json({ commands: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } });
  }),

  // TASK-485: the demo has no robot types to link a robot to.
  http.get('/api/robots/:id/robot-type', () => HttpResponse.json({ robotType: null, linkedBy: null })),

  http.get('/api/robots/:id', ({ params }) => {
    const robot = DEMO_ROBOTS.find((r) => r.id === params.id);
    if (!robot) {
      return HttpResponse.json({ error: 'Robot not found' }, { status: 404 });
    }
    return HttpResponse.json(robot);
  }),

  http.post('/api/robots/:id/command', () => {
    return HttpResponse.json({ success: true });
  }),

  // ========================================================================
  // Agent Mode (TASK-194) — server proxies these to the robot-agent
  // ========================================================================

  http.get('/api/robots/:id/agent-mode/scene', ({ params }) => {
    return HttpResponse.json(demoAgentScene(String(params.id)));
  }),

  http.get('/api/robots/:id/agent-mode', ({ params }) => {
    return HttpResponse.json(demoAgentState(String(params.id)));
  }),

  http.post('/api/robots/:id/agent-mode/command', async ({ params, request }) => {
    const robotId = String(params.id);
    const body = (await request.json().catch(() => ({}))) as { text?: string };

    if (demoAgentEstop.get(robotId)) {
      return HttpResponse.json({
        accepted: false,
        message: 'E-Stop is latched — reset it before sending commands.',
      });
    }

    demoAgentPlanSeq += 1;
    const planId = `plan-demo-${demoAgentPlanSeq}`;
    return HttpResponse.json({
      accepted: true,
      planId,
      message: `Understood — planning "${body.text ?? ''}".`,
    });
  }),

  http.post('/api/robots/:id/agent-mode/toggle', async ({ params, request }) => {
    const robotId = String(params.id);
    const body = (await request.json().catch(() => ({}))) as { enabled?: boolean };
    demoAgentEnabled.set(robotId, body.enabled !== false);
    return HttpResponse.json(demoAgentState(robotId));
  }),

  http.post('/api/robots/:id/agent-mode/estop/reset', ({ params }) => {
    const robotId = String(params.id);
    demoAgentEstop.set(robotId, false);
    return HttpResponse.json(demoAgentState(robotId));
  }),

  http.post('/api/robots/:id/agent-mode/estop', ({ params }) => {
    demoAgentEstop.set(String(params.id), true);
    // `delivered` mirrors the real wire contract: the demo robot always
    // confirms StopMove/Damp, so the clean-stop banner is what demo shows.
    return HttpResponse.json({ ok: true, stopped: true, delivered: true });
  }),

  // ========================================================================
  // Alerts
  // ========================================================================

  http.get('/api/alerts/active', () => {
    return HttpResponse.json({ alerts: DEMO_ALERTS.filter((a) => !a.acknowledged) });
  }),

  http.get('/api/alerts/counts', () => {
    return HttpResponse.json({ counts: { critical: 1, error: 0, warning: 1, info: 1 } });
  }),

  http.get('/api/alerts/history', () => {
    return HttpResponse.json({
      data: DEMO_ALERTS,
      pagination: { page: 1, pageSize: 10, total: DEMO_ALERTS.length, totalPages: 1 },
    });
  }),

  http.get('/api/alerts', () => {
    return HttpResponse.json({
      data: DEMO_ALERTS,
      pagination: { page: 1, pageSize: 10, total: DEMO_ALERTS.length, totalPages: 1 },
    });
  }),

  http.patch('/api/alerts/:id/acknowledge', () => {
    return HttpResponse.json({ success: true });
  }),

  // ========================================================================
  // Jobs / Simulation (empty for demo)
  // ========================================================================

  http.get('/api/jobs/*', () => {
    return HttpResponse.json({ data: [], total: 0 });
  }),

  http.get('/api/simulation/jobs', () => {
    return HttpResponse.json({ jobs: [], backend: 'mock' });
  }),

  http.get('/api/simulation/*', () => {
    return HttpResponse.json({ data: [], total: 0 });
  }),

  // ========================================================================
  // Datasets + episodes (demo data for the curation GUI / episode viewer)
  // ========================================================================

  http.get('/api/datasets', () => {
    return HttpResponse.json({ datasets: [DEMO_DATASET], pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 } });
  }),

  // Before `/api/datasets/:id`, which would otherwise answer this path with a
  // dataset and leave the expectations panel without a list (TASK-353).
  http.get('/api/datasets/robot-types', () => {
    return HttpResponse.json({ robotTypes: DEMO_ROBOT_TYPES });
  }),

  http.get('/api/datasets/:id', ({ params }) => {
    return HttpResponse.json({ dataset: { ...DEMO_DATASET, id: params.id } });
  }),

  http.get('/api/datasets/:id/episodes', () => {
    return HttpResponse.json({ episodes: DEMO_EPISODES });
  }),

  // The demo dataset names its joints in info.json and ships no statistics (TASK-476).
  http.get('/api/datasets/:id/modality', ({ params }) => {
    return HttpResponse.json({ datasetId: params.id, modality: null });
  }),

  http.get('/api/datasets/:id/stats', ({ params }) => {
    return HttpResponse.json({ datasetId: params.id, hasStats: false });
  }),

  http.get('/api/datasets/:id/episodes/:index/frames', ({ params }) => {
    const ep = DEMO_EPISODES.find((e) => e.index === Number(params.index)) ?? DEMO_EPISODES[0];
    const frames = Array.from({ length: ep.frameCount }, (_, i) => ({
      frameIndex: i,
      timestamp: +(i / DEMO_DATASET.fps).toFixed(3),
      action: Array.from({ length: 6 }, (_, j) => +Math.sin(i * 0.1 + j).toFixed(3)),
      observationState: Array.from({ length: 6 }, (_, j) => +Math.sin(i * 0.1 + j).toFixed(3)),
    }));
    return HttpResponse.json({ frames, total: frames.length });
  }),

  // Curation endpoints — echo a plausible revision summary incl. the newly
  // registered dataset revision (matches the real response shape, TASK-168)
  http.post('/api/curation/:id/episodes/delete', async ({ params, request }) => {
    const body = (await request.json()) as { episodes?: number[] };
    const removed = body?.episodes?.length ?? 1;
    return HttpResponse.json({
      datasetId: String(params.id), ok: true, operation: `delete episodes ${body?.episodes ?? []}`,
      output: '/tmp/demo__del', total_episodes: DEMO_EPISODES.length - removed,
      total_frames: 60, stats_recompute_required: false,
      newDatasetId: 'demo-g1-edu-curated', newDatasetName: `${DEMO_DATASET.name} (curated)`,
    });
  }),

  http.post('/api/curation/:id/episodes/:index/trim', async ({ params }) => {
    return HttpResponse.json({
      datasetId: String(params.id), ok: true, operation: `trim episode ${params.index}`,
      output: '/tmp/demo__trim', total_episodes: DEMO_EPISODES.length,
      total_frames: 70, stats_recompute_required: false,
      newDatasetId: 'demo-g1-edu-curated', newDatasetName: `${DEMO_DATASET.name} (curated)`,
    });
  }),

  // AI curation suggestions (Phase-2 "video-use", TASK-168) — canned heuristics
  http.post('/api/curation/:id/suggest', ({ params }) => {
    return HttpResponse.json({
      datasetId: String(params.id), ok: true, operation: 'suggest',
      suggestions: [
        {
          episode: 1, kind: 'trim', start: 3, end: 18,
          reason: 'idle padding: 3 leading / 3 trailing frames below motion threshold 1e-03',
          confidence: 0.78,
        },
        {
          episode: 3, kind: 'delete',
          reason: 'near-zero motion over the whole episode (mean |delta| 4.20e-05 <= 1.00e-03)',
          confidence: 0.9,
        },
        {
          episode: 2, kind: 'trim', start: 0, end: 16,
          reason: 'idle padding: 0 leading / 6 trailing frames below motion threshold 1e-03',
          confidence: 0.77,
        },
      ],
      vlmEnriched: false,
    });
  }),

  // ========================================================================
  // Reward-model evaluation + annotations + incident clips (LeRobot 0.6.0,
  // TASK-179) — demo data so the new panels render in demo mode
  // ========================================================================

  http.get('/api/evaluation/rewards', () => {
    return HttpResponse.json({ rewards: DEMO_EPISODE_REWARDS });
  }),

  http.post('/api/evaluation/reward-model', () => {
    return HttpResponse.json({ jobId: 'demo-reward-job-1' }, { status: 201 });
  }),

  http.get('/api/evaluation/reward-model/:jobId', ({ params }) => {
    return HttpResponse.json({
      job: { id: String(params.jobId), status: 'completed', progress: 100 },
      rewards: DEMO_EPISODE_REWARDS,
    });
  }),

  http.get('/api/datasets/:id/annotations', () => {
    return HttpResponse.json({ annotations: DEMO_ANNOTATIONS });
  }),

  http.post('/api/datasets/:id/annotate', () => {
    return HttpResponse.json({ jobId: 'demo-annotate-job-1' }, { status: 201 });
  }),

  http.get('/api/incidents/:id/clip', () => {
    return HttpResponse.json({
      format: 'jpeg-frames',
      fps: 5,
      capturedAt: '2026-07-04T12:00:00Z',
      frames: Array.from({ length: 15 }, () => DEMO_JPEG_FRAME_B64),
    });
  }),

  http.post('/api/skills/:id/execute', async ({ params, request }) => {
    const body = (await request.json()) as { robotId?: string; parameters?: Record<string, unknown> };
    const startedAt = new Date().toISOString();
    return HttpResponse.json({
      skillId: String(params.id),
      robotId: body?.robotId ?? 'demo-h1-001',
      status: 'completed',
      startedAt,
      completedAt: startedAt,
      duration: 4200,
      parameters: body?.parameters ?? {},
      output: { note: 'demo execution' },
      retryCount: 0,
    });
  }),

  // ========================================================================
  // Marketplace (Skill & Data Marketplace demo data)
  // ========================================================================

  http.get('/api/marketplace/listings', ({ request }) => {
    const url = new URL(request.url);
    const type = url.searchParams.get('type');
    const robotType = url.searchParams.get('robotType');
    const baseModel = url.searchParams.get('baseModel');
    const search = url.searchParams.get('search');
    const featured = url.searchParams.get('featured');
    const trending = url.searchParams.get('trending');

    const listings = demoMarketplaceListings
      .filter((l) => {
        if (demoUnpublishedListingIds.has(l.id)) return false;
        if (type && l.type !== type) return false;
        if (robotType && l.robotType !== robotType) return false;
        if (baseModel && l.baseModel !== baseModel) return false;
        if (featured === 'true' && !l.isFeatured) return false;
        if (trending === 'true' && !l.isTrending) return false;
        if (search) {
          const q = search.toLowerCase();
          return (
            l.title.toLowerCase().includes(q) ||
            l.shortDescription.toLowerCase().includes(q) ||
            l.tags.some((t) => t.toLowerCase().includes(q))
          );
        }
        return true;
      })
      .map(withoutReviews);

    return HttpResponse.json({ listings, total: listings.length });
  }),

  http.post('/api/marketplace/listings', async ({ request }) => {
    const body = (await request.json()) as CreateListingInput;
    const priceTiers = (body.priceTiers ?? []).map((t) => ({
      tier: t.tier,
      label: DEMO_TIER_LABELS[t.tier] ?? t.tier,
      description: t.description ?? '',
      priceCredits: t.priceCredits,
      features: t.features ?? [],
    }));
    const listing: MarketplaceListing = {
      id: `ml-demo-${Date.now()}`,
      type: body.type,
      title: body.title,
      shortDescription: body.shortDescription,
      fullDescription: body.fullDescription,
      seller: {
        id: 'demo-user',
        displayName: 'Demo User',
        tier: 'silver',
        totalSales: 0,
        rating: 0,
        avatarInitials: 'DU',
      },
      robotType: body.robotType,
      baseModel: body.baseModel,
      tags: body.tags ?? [],
      rating: 0,
      reviewCount: 0,
      downloadCount: 0,
      isTrending: false,
      isFeatured: false,
      taskCategory: body.taskCategory,
      successRate: body.successRate,
      adapterSizeMB: body.adapterSizeMB,
      episodeCount: body.episodeCount,
      frameCount: body.frameCount,
      datasetSizeGB: body.datasetSizeGB,
      collectionMethod: body.collectionMethod,
      priceTiers,
      lowestPriceCredits: Math.min(...priceTiers.map((t) => t.priceCredits)),
      createdAt: new Date().toISOString(),
      reviews: [],
    };
    demoMarketplaceListings.unshift(listing);
    demoMyListings.unshift({ listing: withoutReviews(listing), totalRevenue: 0, totalDownloads: 0, status: 'active' as const });
    return HttpResponse.json({ listing }, { status: 201 });
  }),

  http.get('/api/marketplace/listings/:id', ({ params }) => {
    const listing = demoMarketplaceListings.find((l) => l.id === params.id);
    if (!listing) {
      return HttpResponse.json({ error: 'Listing not found' }, { status: 404 });
    }
    return HttpResponse.json({ listing });
  }),

  // Seller acts (TASK-272): same contract as the server — own listings only,
  // and a listing somebody bought can be unpublished but not deleted.
  ...(['unpublish', 'publish'] as const).map((act) =>
    http.post(`/api/marketplace/listings/:id/${act}`, ({ params }) => {
      const mine = demoMyListings.find((m) => m.listing.id === params.id);
      if (!mine) return HttpResponse.json({ error: 'Only the seller can change this listing' }, { status: 403 });
      if (act === 'unpublish') demoUnpublishedListingIds.add(mine.listing.id);
      else demoUnpublishedListingIds.delete(mine.listing.id);
      mine.status = act === 'unpublish' ? 'draft' : 'active';
      return HttpResponse.json({ listing: mine.listing });
    }),
  ),

  http.delete('/api/marketplace/listings/:id', ({ params }) => {
    const index = demoMyListings.findIndex((m) => m.listing.id === params.id);
    if (index === -1) return HttpResponse.json({ error: 'Only the seller can delete this listing' }, { status: 403 });
    if (demoMyListings[index].totalRevenue > 0) {
      return HttpResponse.json(
        { error: 'Buyers hold a licence to this listing — unpublish it instead' },
        { status: 409 },
      );
    }
    demoMyListings.splice(index, 1);
    const listingIndex = demoMarketplaceListings.findIndex((l) => l.id === params.id);
    if (listingIndex !== -1) demoMarketplaceListings.splice(listingIndex, 1);
    return HttpResponse.json({ id: params.id, outcome: 'deleted' });
  }),

  http.post('/api/marketplace/listings/:id/purchase', async ({ params, request }) => {
    const body = (await request.json()) as { tier: MarketplaceLicenseTier };
    const listing = demoMarketplaceListings.find((l) => l.id === params.id);
    if (!listing) {
      return HttpResponse.json({ error: 'Listing not found' }, { status: 404 });
    }
    const tier = listing.priceTiers.find((t) => t.tier === body.tier);
    if (!tier) {
      return HttpResponse.json({ error: 'Unknown license tier for this listing' }, { status: 400 });
    }
    if (demoMyListings.some((m) => m.listing.id === listing.id)) {
      return HttpResponse.json(
        { error: 'Sellers cannot purchase their own listing' },
        { status: 400 }
      );
    }
    if (demoMyPurchases.some((p) => p.listingId === listing.id)) {
      return HttpResponse.json({ error: 'You already own this listing' }, { status: 400 });
    }
    if (demoCreditBalance < tier.priceCredits) {
      return HttpResponse.json(
        { error: 'Insufficient credits', balance: demoCreditBalance, required: tier.priceCredits },
        { status: 402 }
      );
    }
    demoCreditBalance -= tier.priceCredits;
    const purchase: MarketplacePurchase = {
      id: `mp-demo-${Date.now()}`,
      listingId: listing.id,
      listing: withoutReviews(listing),
      licenseTier: tier.tier,
      purchasedAt: new Date().toISOString(),
      creditsSpent: tier.priceCredits,
    };
    demoMyPurchases.unshift(purchase);
    return HttpResponse.json({ purchase, balance: demoCreditBalance }, { status: 201 });
  }),

  http.get('/api/marketplace/listings/:id/download', ({ params }) => {
    const listing = demoMarketplaceListings.find((l) => l.id === params.id);
    if (!listing) {
      return HttpResponse.json({ error: 'Listing not found' }, { status: 404 });
    }
    if (!demoUserOwnsOrSells(listing.id)) {
      return HttpResponse.json(
        { error: 'You must purchase this listing to download it' },
        { status: 403 }
      );
    }
    listing.downloadCount += 1;
    const slug = listing.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const isSkill = listing.type === 'skill';
    return HttpResponse.json({
      fileName: isSkill ? `${slug}-adapter.safetensors` : `${slug}-lerobot-v3.tar.gz`,
      fileSizeBytes: isSkill
        ? Math.round((listing.adapterSizeMB ?? 128) * 1024 * 1024)
        : Math.round((listing.datasetSizeGB ?? 1) * 1024 * 1024 * 1024),
      checksumSha256: `${listing.id.replace(/-/g, '')}a7f3b2c9e1d4f6081b3c5d7e9f0a2b4c6d8e0f1a2b3c4d5e6f7a8b9c0d1e2f3`.slice(0, 64),
      format: isSkill ? 'safetensors' : 'lerobot-v3',
      version: '1.0.0',
      url: null,
      expiresInSeconds: null,
    });
  }),

  http.get('/api/marketplace/listings/:id/download/file', ({ params }) => {
    const listing = demoMarketplaceListings.find((l) => l.id === params.id);
    if (!listing) {
      return HttpResponse.json({ error: 'Artifact not found' }, { status: 404 });
    }
    if (!demoUserOwnsOrSells(listing.id)) {
      return HttpResponse.json(
        { error: 'You must purchase this listing to download it' },
        { status: 403 }
      );
    }
    // Small deterministic pseudo-random payload (64 KB)
    const bytes = new Uint8Array(64 * 1024);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 31 + 7) % 256;
    }
    return new HttpResponse(bytes.buffer, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.length),
        'Content-Disposition': 'attachment; filename="demo-artifact.bin"',
      },
    });
  }),

  http.post('/api/marketplace/listings/:id/reviews', async ({ params, request }) => {
    const body = (await request.json()) as SubmitReviewInput;
    const listing = demoMarketplaceListings.find((l) => l.id === params.id);
    if (!listing) {
      return HttpResponse.json({ error: 'Listing not found' }, { status: 404 });
    }
    if (demoMyListings.some((m) => m.listing.id === listing.id)) {
      return HttpResponse.json(
        { error: 'Sellers cannot review their own listing' },
        { status: 403 }
      );
    }
    if (!demoMyPurchases.some((p) => p.listingId === listing.id)) {
      return HttpResponse.json(
        { error: 'You must purchase this listing before reviewing it' },
        { status: 403 }
      );
    }
    if (listing.reviews.some((r) => r.authorName === 'Demo User')) {
      return HttpResponse.json(
        { error: 'You already reviewed this listing' },
        { status: 400 }
      );
    }
    const review: MarketplaceReview = {
      id: `r-demo-${Date.now()}`,
      authorName: 'Demo User',
      authorTier: 'silver',
      rating: body.rating,
      body: body.body,
      createdAt: new Date().toISOString(),
      robotType: body.robotType ?? 'Generic',
    };
    const newCount = listing.reviewCount + 1;
    const newRating = +(((listing.rating * listing.reviewCount) + body.rating) / newCount).toFixed(1);
    listing.reviews.unshift(review);
    listing.rating = newRating;
    listing.reviewCount = newCount;
    return HttpResponse.json({ review, rating: newRating, reviewCount: newCount }, { status: 201 });
  }),

  http.get('/api/marketplace/my/purchases', () => {
    return HttpResponse.json({ purchases: demoMyPurchases });
  }),

  http.get('/api/marketplace/my/listings', () => {
    return HttpResponse.json({ listings: demoMyListings });
  }),

  http.get('/api/marketplace/credits/balance', () => {
    return HttpResponse.json({ balance: demoCreditBalance });
  }),

  // ========================================================================
  // Empty demo collections retain each endpoint's response contract.
  // A generic envelope can put undefined or objects into array store slices.
  // ========================================================================

  http.get('/api/teleoperation/sessions', () => HttpResponse.json({
    sessions: [],
    pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
  })),
  http.get('/api/federated/rounds', () => HttpResponse.json({
    rounds: [], total: 0, limit: 20, offset: 0,
  })),
  http.get('/api/federated/convergence', () => HttpResponse.json([])),
  http.get('/api/federated/privacy-budgets', () => HttpResponse.json({
    budgets: [], totalRobots: 0,
  })),
  http.get('/api/federated/metrics/rohe', () => HttpResponse.json({
    period: { start: new Date().toISOString(), end: new Date().toISOString() },
    totalInterventions: 0, performanceImprovement: 0, improvementPerIntervention: 0,
    byRobot: {}, byTask: {},
  })),
  http.get('/api/digital-twins', () => HttpResponse.json([])),
  http.get('/api/updates', () => HttpResponse.json([])),
  http.get('/api/models/versions', () => HttpResponse.json({ modelVersions: [] })),
  // The Models page asks which checkpoint uploads are still on their way
  // (TASK-498). The demo has none; without this the GET catch-all answers 404.
  http.get('/api/models/uploads', () => HttpResponse.json({ uploads: [] })),
  http.get('/api/skills', () => HttpResponse.json({
    skills: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  })),

  // ========================================================================
  // Safety — the fleet Stop button is mounted on the dashboard, so these two
  // are requested on the demo's very first page.
  // ========================================================================

  http.get('/api/safety/fleet', () => HttpResponse.json(demoFleetSafety())),
  http.get('/api/safety/events', () => HttpResponse.json({ events: [], count: 0 })),
  http.get('/api/safety/robots/:id', ({ params }) =>
    HttpResponse.json(demoRobotSafety(String(params.id)))
  ),

  // ========================================================================
  // Account, workspace and tenancy chrome
  // ========================================================================

  http.get('/api/config/features', () => HttpResponse.json({
    multiTenancyEnabled: false,
    selfRegistrationEnabled: true,
    signInRequired: true,
    natsEnabled: false,
    rustfsEnabled: false,
    // The demo shows the storage-nodes page as a placeholder (TASK-514).
    storageNodesConfigured: true,
  })),
  http.get('/api/settings', () => HttpResponse.json(DEMO_SETTINGS)),
  http.get('/api/auth/mfa/status', () => HttpResponse.json({
    mfaEnabled: false,
    totpConfigured: false,
    hasRecoveryCodes: false,
  })),
  http.get('/api/team/service-accounts', () => HttpResponse.json({ accounts: [] })),
  http.get('/api/team', () => HttpResponse.json({ members: [] })),
  http.get('/api/tenants/current', () => HttpResponse.json(DEMO_TENANT)),
  http.get('/api/tenants', () => HttpResponse.json({ tenants: [] })),

  // ========================================================================
  // Missions — patrol and host mode answer with bare arrays (TASK-212/213)
  // ========================================================================

  http.get('/api/patrol/routes', () => HttpResponse.json([])),
  http.get('/api/patrol/runs', () => HttpResponse.json([])),
  http.get('/api/patrol/places', () => HttpResponse.json([])),
  http.get('/api/patrol/findings', () => HttpResponse.json([])),
  http.get('/api/tour/routes', () => HttpResponse.json([])),
  http.get('/api/tour/places', () => HttpResponse.json([])),
  http.get('/api/tour/runs', () => HttpResponse.json([])),

  // ========================================================================
  // Command history, incidents and deployments
  // ========================================================================

  http.get('/api/command/history', () => HttpResponse.json({
    entries: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  })),
  http.get('/api/incidents/dashboard', () => HttpResponse.json({
    totalIncidents: 0,
    openIncidents: 0,
    incidentsBySeverity: {},
    incidentsByType: {},
    incidentsByStatus: {},
    overdueNotifications: 0,
    pendingNotifications: 0,
    recentIncidents: [],
    averageResolutionTimeHours: null,
  })),
  http.get('/api/incidents', () => HttpResponse.json({
    incidents: [], page: 1, limit: 20, total: 0, totalPages: 0,
  })),
  http.get('/api/deployments', () => HttpResponse.json({
    deployments: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  })),

  // ========================================================================
  // The rest of what the demo navigation actually requests: the training
  // queue, and the voice + memory channels the Agent Mode console opens. Each one was found by the e2e contract spec.
  // ========================================================================

  http.get('/api/training/jobs', () => HttpResponse.json({
    jobs: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  })),

  // No voice sidecar answers in a static demo build, and `available: false` is
  // what the UI degrades on — the honest answer, not an empty envelope.
  http.get('/api/robots/:id/voice/health', () => HttpResponse.json({
    available: false, service: null, adapter: null,
  })),
  http.get('/api/robots/:id/voice/status', () => HttpResponse.json({
    state: 'idle', paused: false,
    wake: { enabled: false, windowOpenS: null },
    contextId: null, lastTranscript: null, lastReply: null, metrics: {},
  })),
  http.get('/api/robots/:id/voice/volume', () => HttpResponse.json({ volume: 50 })),
  // EventSource, not axios: an open stream that never speaks, which is exactly
  // what a demo with no microphone has to say.
  http.get('/api/robots/:id/voice/events', () =>
    new HttpResponse(': demo voice stream\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    })
  ),
  // `null` is the documented "this deployment cannot answer" digest — unknown,
  // which is true here, rather than a fabricated set of counts.
  http.get('/api/robots/:id/agent-mode/memory', () => HttpResponse.json(null)),

  // A2A reads are POSTs, which the GET catch-all below does not see: unhandled,
  // they left the page through the preview's /api proxy and the A2A pages
  // rendered whatever answered on :3001 (TASK-373). The demo has no A2A peers,
  // so every list is empty.
  http.post('/api/a2a/agent/list', () => HttpResponse.json({ agents: [] })),
  http.post('/api/a2a/task/list', () => HttpResponse.json({ tasks: [] })),
  http.post('/api/a2a/events/get', () => HttpResponse.json({ events: [] })),
  http.post('/api/a2a/conversation/list', () => HttpResponse.json({ conversations: [] })),
  http.post('/api/a2a/message/list', () => HttpResponse.json({ messages: [] })),

  // ========================================================================
  // Catch-all: a GET /api/* nobody wrote a handler for is a 404, loudly.
  //
  // It used to answer `{ data: [], total: 0, items: [] }` — an envelope no
  // store reads, so a store doing `state.rows = response.rows` stored
  // `undefined` and the page crashed somewhere else entirely. A 404 puts the
  // store on the `catch` path it already has, and the header lets the e2e
  // contract spec name the endpoint that is missing.
  // ========================================================================

  http.get('/api/*', ({ request }) => {
    const { pathname } = new URL(request.url);
    const message = `No demo handler for GET ${pathname}`;
    if (import.meta.env?.DEV) {
      console.error(`[msw] ${message} — add one in src/mocks/handlers.ts`);
    }
    return HttpResponse.json(
      { error: message },
      { status: 404, headers: { 'x-msw-unhandled': '1' } }
    );
  }),
];

// ============================================================================
// Agent Mode demo state (mutable so toggle/E-Stop persist per session)
// ============================================================================

/** Hands out plan ids; the demo plan driver replays a plan for each one. */
let demoAgentPlanSeq = 0;
const demoAgentEnabled = new Map<string, boolean>();
const demoAgentEstop = new Map<string, boolean>();

function demoAgentScene(robotId: string) {
  return createDemoScene(robotId);
}

function demoAgentState(robotId: string): AgentModeState {
  return {
    ...createDemoAgentState(robotId),
    enabled: demoAgentEnabled.get(robotId) ?? true,
    estopActive: demoAgentEstop.get(robotId) ?? false,
    scene: demoAgentScene(robotId),
  };
}

// ============================================================================
// Safety demo state — every demo robot armed, nothing stopped
// ============================================================================

function demoRobotSafety(robotId: string): RobotSafetyStatus {
  const robot = DEMO_ROBOTS.find((r) => r.id === robotId);
  return {
    robotId,
    robotName: robot?.name ?? robotId,
    status: 'armed',
    stopCategory: 2,
    requiresManualReset: false,
    operatingMode: 'automatic',
    serverConnected: true,
    lastServerHeartbeat: new Date().toISOString(),
    currentSpeed: 0,
    activeSpeedLimit: 1500,
    activeForceLimit: 150,
    systemHealthy: true,
    warnings: [],
    lastCheckTimestamp: new Date().toISOString(),
  };
}

function demoFleetSafety(): FleetSafetyStatus {
  return {
    timestamp: new Date().toISOString(),
    robots: DEMO_ROBOTS.map((r) => demoRobotSafety(r.id)),
    anyTriggered: false,
    triggeredCount: 0,
  };
}

// ============================================================================
// Account / workspace demo records
// ============================================================================

const DEMO_SETTINGS: UserSettings = {
  id: 'demo-settings',
  userId: MOCK_USER.id,
  theme: 'dark',
  language: 'en',
  compactMode: false,
  emailNotifications: true,
  alertsEnabled: true,
  maintenanceReminders: true,
  weeklyDigest: false,
  defaultDashboardView: 'fleet',
  refreshIntervalSec: 30,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const DEMO_TENANT: Organization = {
  id: 'demo-tenant',
  slug: 'demo',
  name: 'NeoDEM Demo',
  logoUrl: null,
  plan: 'demo',
  settings: '{}',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  isDefault: true,
  counts: { users: 1, robots: DEMO_ROBOTS.length, datasets: 1, trainingJobs: 0 },
};

// ============================================================================
// Marketplace demo state (mutable so purchases/reviews persist per session)
// ============================================================================

const demoMarketplaceListings: MarketplaceListing[] = DEMO_MARKETPLACE_LISTINGS.map((l) => ({
  ...l,
  reviews: [...l.reviews],
}));
const demoMyPurchases: MarketplacePurchase[] = [...DEMO_MY_PURCHASES];
const demoMyListings = DEMO_MY_LISTINGS.map((m) => ({ ...m }));
/** Listings the demo seller unpublished: out of the browse, still in "My listings". */
const demoUnpublishedListingIds = new Set<string>();
let demoCreditBalance = DEMO_MARKETPLACE_CREDIT_BALANCE;

/** Mirrors the real API's download gate: purchaser or seller only. */
function demoUserOwnsOrSells(listingId: string): boolean {
  return (
    demoMyPurchases.some((p) => p.listingId === listingId) ||
    demoMyListings.some((m) => m.listing.id === listingId)
  );
}

const DEMO_TIER_LABELS: Record<MarketplaceLicenseTier, string> = {
  research: 'Research',
  per_robot: 'Per Robot',
  per_fleet: 'Per Fleet',
  enterprise: 'Enterprise',
};

// Demo dataset/episodes for the episode viewer + curation GUI
const DEMO_ROBOT_TYPE_BASE = {
  cameras: [],
  capabilities: [],
  limits: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const DEMO_ROBOT_TYPES = [
  { ...DEMO_ROBOT_TYPE_BASE, id: 'unitree-g1-edu', name: 'Unitree G1 + Dex3', manufacturer: 'Unitree Robotics', model: 'G1 EDU (Dex3-1)', actionDim: 43, proprioceptionDim: 43 },
  { ...DEMO_ROBOT_TYPE_BASE, id: 'unitree-g1', name: 'Unitree G1', manufacturer: 'Unitree Robotics', model: 'G1', actionDim: 29, proprioceptionDim: 29 },
  { ...DEMO_ROBOT_TYPE_BASE, id: 'so101', name: 'SO-101 arm', manufacturer: 'The Robot Studio', model: 'SO-101', actionDim: 6, proprioceptionDim: 6 },
];

const DEMO_DATASET = {
  id: 'demo-g1-edu',
  name: 'G1 EDU — pick & place (demo)',
  description: 'Synthetic Unitree G1 EDU (Dex3-1) teleop demo dataset',
  robotTypeId: 'unitree-g1-edu',
  storagePath: '/tmp/neodem-datasets/demo-g1-edu',
  lerobotVersion: 'v2.1',
  fps: 30,
  totalFrames: 86,
  totalDuration: 2.87,
  demonstrationCount: 4,
  qualityScore: 82,
  infoJson: { features: {} },
  statsJson: {},
  status: 'ready',
  createdAt: '2026-06-21T10:00:00Z',
  updatedAt: '2026-06-21T10:00:00Z',
  robotType: { id: 'unitree-g1-edu', name: 'Unitree G1 + Dex3', manufacturer: 'Unitree Robotics', model: 'G1 EDU (Dex3-1)', actionDim: 43, proprioceptionDim: 43 },
};

const DEMO_EPISODES = [
  { index: 0, frameCount: 20, durationSeconds: 0.67, flagged: false },
  { index: 1, frameCount: 21, durationSeconds: 0.7, flagged: false },
  { index: 2, frameCount: 22, durationSeconds: 0.73, flagged: false },
  { index: 3, frameCount: 23, durationSeconds: 0.77, flagged: true },
];

// ============================================================================
// Reward-model / annotation / incident-clip demo data (TASK-179)
// ============================================================================

/** Smooth 0→target progress curve with a little noise, `n` samples. */
function demoProgressCurve(n: number, target: number): number[] {
  return Array.from({ length: n }, (_, i) => {
    const t = i / (n - 1);
    const sigmoid = 1 / (1 + Math.exp(-10 * (t - 0.5)));
    const noise = 0.02 * Math.sin(i * 1.7);
    return +Math.min(1, Math.max(0, target * sigmoid + noise)).toFixed(4);
  });
}

const DEMO_EPISODE_REWARDS = [
  {
    id: 'demo-reward-ep0',
    datasetId: 'demo-g1-edu',
    episodeIndex: 0,
    rewardType: 'robometer',
    score: 0.87,
    success: true,
    curve: demoProgressCurve(20, 0.9),
    fps: 30,
    jobId: 'demo-reward-job-1',
    createdAt: '2026-07-04T12:00:00Z',
  },
  {
    id: 'demo-reward-ep1',
    datasetId: 'demo-g1-edu',
    episodeIndex: 1,
    rewardType: 'robometer',
    score: 0.34,
    success: false,
    curve: demoProgressCurve(21, 0.38),
    fps: 30,
    jobId: 'demo-reward-job-1',
    createdAt: '2026-07-04T12:00:00Z',
  },
];

const DEMO_ANNOTATIONS = [
  {
    episodeIndex: 0,
    subtasks: [
      { startS: 0.0, endS: 0.3, text: 'Reach toward the red cube' },
      { startS: 0.3, endS: 0.5, text: 'Grasp the cube with the Dex3 hand' },
      { startS: 0.5, endS: 0.67, text: 'Place the cube in the target bin' },
    ],
    vqa: [
      { question: 'Which object is being manipulated?', answer: 'A red cube on the table.' },
      { question: 'Did the grasp succeed?', answer: 'Yes, the cube is lifted cleanly.' },
    ],
  },
  {
    episodeIndex: 1,
    subtasks: [
      { startS: 0.0, endS: 0.4, text: 'Reach toward the red cube' },
      { startS: 0.4, endS: 0.7, text: 'Attempt grasp — cube slips from the fingers' },
    ],
    vqa: [{ question: 'Did the grasp succeed?', answer: 'No, the cube slipped during closing.' }],
  },
];

/** Minimal valid 1x1 JPEG (base64) reused for every demo clip frame. */
const DEMO_JPEG_FRAME_B64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==';
