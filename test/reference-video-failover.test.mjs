import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  isQuotaError,
  isUnburnedQuotaError,
} from '../src/gateway/quota-failover.mjs';
import {
  AccountPool,
  MAX_UNBURNED_QUOTA_FAILOVER_ATTEMPTS,
  planRetry,
} from '../src/gateway/pool.mjs';
import {
  createMediaExecutor,
  resolveReferenceVideoHighFirst,
} from '../src/gateway/media-execution.mjs';
import { startNativeVideoGeneration } from '../src/gateway/native-video-start.mjs';
import { runNativeVideoGeneration } from '../src/gateway/native-video-generation.mjs';
import { makeFakeTurn, makeVideoProcessQueryFrame } from './helpers/native-media-helpers.mjs';

const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);
const TINY_MP4_DATA_URL = `data:video/mp4;base64,${TINY_MP4.toString('base64')}`;

function makeAccount(id, tier, { email = `${id}@example.com`, nativeTier = null } = {}) {
  const tierMap = { free: 1, pro: 2, ultra: 3, plus: 4, ultra_neon: 5 };
  const nt = nativeTier ?? tierMap[tier] ?? null;
  return {
    id,
    email,
    enabled: true,
    status: 'ready',
    authenticationStatus: 'signed_in',
    subscription: nt
      ? {
          source: 'official',
          provider: 'google-robin',
          rpc: 'GetUserStatus',
          status: 'ok',
          nativeTier: nt,
          updatedAt: new Date().toISOString(),
        }
      : { source: 'unknown', status: 'unqueried' },
    providerStates: {},
    modelStates: {},
  };
}

function makeFakeAccounts(list) {
  return {
    list: () => list,
    getValidAccessToken: async (id) => `secret-token-${id}`,
    getClientInstanceId: () => 'client-1',
    invalidate: () => {},
  };
}

function makeFakeReqRes() {
  const req = new EventEmitter();
  req.aborted = false;
  const res = new EventEmitter();
  res.writableEnded = false;
  res.headersSent = false;
  res.destroyed = false;
  res.setHeader = () => {};
  return { req, res };
}

test('resolveReferenceVideoHighFirst defaults true and can be disabled via env or settings', () => {
  assert.equal(resolveReferenceVideoHighFirst({}, {}), true);
  assert.equal(resolveReferenceVideoHighFirst({}, { GEMINI_REFERENCE_VIDEO_HIGH_FIRST: '0' }), false);
  assert.equal(resolveReferenceVideoHighFirst({}, { GEMINI_REFERENCE_VIDEO_HIGH_FIRST: 'false' }), false);
  assert.equal(resolveReferenceVideoHighFirst({}, { GEMINI_REFERENCE_VIDEO_HIGH_FIRST: '1' }), true);
  assert.equal(resolveReferenceVideoHighFirst({}, { GEMINI_REFERENCE_VIDEO_HIGH_FIRST: 'true' }), true);
  assert.equal(resolveReferenceVideoHighFirst({ referenceVideoHighFirst: false }, {}), false);
  assert.equal(resolveReferenceVideoHighFirst({ referenceVideoHighFirst: false }, { GEMINI_REFERENCE_VIDEO_HIGH_FIRST: '1' }), true);
});

test('isQuotaError and isUnburnedQuotaError classify 429/gRPC8/quota codes and require generationCommitted === false', () => {
  assert.equal(isQuotaError({ status: 429 }), true);
  assert.equal(isQuotaError({ grpcStatus: 8 }), true);
  assert.equal(isQuotaError({ nativeEvidence: { grpcStatus: 8 } }), true);
  assert.equal(isQuotaError({ code: 'NATIVE_QUOTA_EXHAUSTED' }), true);
  assert.equal(isQuotaError({ code: 'NATIVE_QUOTA_INSUFFICIENT' }), true);
  assert.equal(isQuotaError({ code: 'NATIVE_RATE_LIMITED' }), true);
  assert.equal(isQuotaError({ status: 500, code: 'INTERNAL_ERROR' }), false);

  assert.equal(isUnburnedQuotaError({ code: 'NATIVE_QUOTA_EXHAUSTED', status: 429, generationCommitted: false }), true);
  assert.equal(isUnburnedQuotaError({ grpcStatus: 8, generationCommitted: false }), true);
  assert.equal(isUnburnedQuotaError({ code: 'NATIVE_QUOTA_EXHAUSTED', status: 429, generationCommitted: true }), false);
  assert.equal(isUnburnedQuotaError({ code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 }), false);
});

test('pool routes high_first to Pro/Ultra before Unknown/Plus and traverses 5 accounts on unburned quota', async () => {
  const accountsList = [
    makeAccount('plus-1', 'plus'),
    makeAccount('plus-2', 'plus'),
    makeAccount('unk-1', 'unknown'),
    makeAccount('pro-1', 'pro'),
    makeAccount('ultra-1', 'ultra'),
  ];
  const pool = new AccountPool(makeFakeAccounts(accountsList), {
    allowFailover: true,
    allowQuotaFailover: false,
  });

  const tried = [];
  const res = await pool.run(
    {
      owner: 'api',
      model: 'gemini-helium',
      excludeConfirmedFree: true,
      preferTierOrder: 'high_first',
    },
    async (acc) => {
      tried.push(acc);
      if (tried.length < 5) {
        throw Object.assign(new Error('quota'), {
          code: 'NATIVE_QUOTA_EXHAUSTED',
          status: 429,
          grpcStatus: 8,
          generationCommitted: false,
        });
      }
      return { ok: true, acc };
    },
  );

  assert.equal(res.result.ok, true);
  assert.equal(tried.length, 5);
  assert.deepEqual(new Set(tried.slice(0, 2)), new Set(['pro-1', 'ultra-1']));
  assert.equal(tried[2], 'unk-1');
  assert.deepEqual(new Set(tried.slice(3, 5)), new Set(['plus-1', 'plus-2']));
  pool.close();
});

test('pool caps unburned quota traversal at MAX_UNBURNED_QUOTA_FAILOVER_ATTEMPTS', async () => {
  const accountsList = Array.from({ length: 7 }, (_, i) => makeAccount(`pro-${i + 1}`, 'pro'));
  const pool = new AccountPool(makeFakeAccounts(accountsList), {
    allowFailover: true,
    allowQuotaFailover: false,
  });

  const tried = [];
  await assert.rejects(
    () => pool.run(
      {
        owner: 'api',
        model: 'gemini-helium',
        excludeConfirmedFree: true,
        preferTierOrder: 'high_first',
      },
      async (acc) => {
        tried.push(acc);
        throw Object.assign(new Error('quota'), {
          code: 'NATIVE_RATE_LIMITED',
          status: 429,
          generationCommitted: false,
        });
      },
    ),
    (err) => err?.code === 'NATIVE_RATE_LIMITED',
  );

  assert.equal(tried.length, MAX_UNBURNED_QUOTA_FAILOVER_ATTEMPTS);
  pool.close();
});

test('planRetry and pool stop immediately when generationCommitted is true (no double-generation)', async () => {
  const stopDecision = planRetry(
    {
      error: { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429, grpcStatus: 8, generationCommitted: true },
      kind: 'quota',
      rawAutomaticKind: null,
      verifiedEmpty: false,
      explicitQuota: true,
    },
    { attempt: 0, maxAttempts: 4, quotaFailures: 0, emptyRecoveries: 0, shortOutputRecoveries: 0, toolProtocolRecoveries: 0, nonTransportRecoveries: 0, sameAccountRetries: 0, downgradeBackoffRetries: 0, triedCount: 1 },
    { allowFailover: true, allowQuotaFailover: true, allowEmptyResponseFailover: false, allowAutomaticRecovery: true },
    { hasAlternative: true },
  );
  assert.equal(stopDecision.action, 'stop');

  const pool = new AccountPool(makeFakeAccounts([makeAccount('pro-1', 'pro'), makeAccount('pro-2', 'pro')]), {
    allowFailover: true,
    allowQuotaFailover: true,
  });
  let calls = 0;
  await assert.rejects(
    () => pool.run(
      { owner: 'api', model: 'gemini-helium', preferTierOrder: 'high_first' },
      async () => {
        calls++;
        throw Object.assign(new Error('committed'), {
          code: 'NATIVE_QUOTA_EXHAUSTED',
          status: 429,
          generationCommitted: true,
        });
      },
    ),
    (err) => err?.generationCommitted === true,
  );
  assert.equal(calls, 1);
  pool.close();
});

test('startNativeVideoGeneration keeps generationCommitted=false on pending + terminal gRPC 8 / 429', async () => {
  const pendingFrame = makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_term_q', reqId: 'r_term_q' });
  const endEvent = { type: 'end', grpcStatus: 8, httpStatus: 429, message: 'Resource exhausted' };

  await assert.rejects(
    () => startNativeVideoGeneration(
      'tok-1',
      {
        prompt: 'test',
        effectivePrompt: 'Generate a video: test',
        model: 'omni-1.2',
        modelSpec: { id: 'omni-1.2', routingModel: 'gemini-helium', modeCategory: 6, thinkingLevel: 1, smartModelSelection: true },
        aspectRatio: '9:16',
        format: 'mp4',
        mimeType: 'video/mp4',
        images: [],
        videos: [],
      },
      {
        openTurn: () => makeFakeTurn([pendingFrame], endEvent),
      },
    ),
    (err) => err?.generationCommitted === false && (err?.status === 429 || err?.grpcStatus === 8 || err?.nativeEvidence?.grpcStatus === 8),
  );
});

test('runNativeVideoGeneration preserves generationCommitted=false for unburned NATIVE_RATE_LIMITED', async () => {
  await assert.rejects(
    () => runNativeVideoGeneration(
      'tok-1',
      {
        prompt: 'test',
        effectivePrompt: 'Generate a video: test',
        model: 'omni-1.2',
        modelSpec: { id: 'omni-1.2', routingModel: 'gemini-helium', modeCategory: 6, thinkingLevel: 1, smartModelSelection: true },
        aspectRatio: '9:16',
        format: 'mp4',
        mimeType: 'video/mp4',
        images: [],
        videos: [],
      },
      {
        openTurn: () => ({
          events: (async function* () {
            yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_rl', reqId: 'r_rl' }) };
            yield { type: 'end', grpcStatus: 8, httpStatus: 429, message: 'Rate limited' };
          })(),
          cancel: () => {},
        }),
        deleteConversation: async () => ({ ok: true }),
      },
    ),
    (err) => err?.generationCommitted === false && err?.status === 429,
  );
});

test('media-execution routes reference video high_first, regular video lowest_first, respects toggle, and redacts logs', async () => {
  const prevEnv = process.env.GEMINI_REFERENCE_VIDEO_HIGH_FIRST;
  const origWarn = console.warn;
  const logged = [];
  console.warn = (msg) => logged.push(String(msg));

  try {
    const accountsList = [
      makeAccount('plus-secret@example.com', 'plus', { email: 'plus-secret@example.com' }),
      makeAccount('pro-secret@example.com', 'pro', { email: 'pro-secret@example.com' }),
    ];
    const poolCalls = [];
    const fakePool = {
      run: async (opts, fn) => {
        poolCalls.push(opts);
        const target = opts.preferTierOrder === 'high_first'
          ? accountsList[1].id
          : accountsList[0].id;
        return { result: await fn(target, {}) };
      },
    };
    let active = 0;
    const state = {
      isClosing: () => false,
      getActive: () => active,
      incTotalRequests: () => {},
      incTotalErrors: () => {},
      inFlightTasks: new Set(),
      controllers: new Set(),
      requests: [],
    };
    const executor = createMediaExecutor({
      store: { settings: () => ({ maxConcurrent: 4, timeoutMs: 30000, maxPromptBytes: 0, maxRequestImages: 8 }) },
      accounts: makeFakeAccounts(accountsList),
      provider: { blobCache: null },
      pool: fakePool,
      openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]),
      uploadImages: async (_tok, imgs) => imgs.map((_, i) => ({ blobId: `b_${i}`, mimeType: 'video/mp4' })),
      downloadGeneratedImage: async () => { throw new Error('unused'); },
      downloadGeneratedMusic: async () => { throw new Error('unused'); },
      downloadGeneratedVideo: async () => ({ data: TINY_MP4, mimeType: 'video/mp4', filename: 'out.mp4' }),
      pollVideoTurn: async () => { throw new Error('unused'); },
      videoPollIntervalMs: 10,
      effectiveDeleteConversation: async () => ({ ok: true }),
      assertPromptByteLimit: () => {},
      slotControls: { acquireTurnSlot: () => active++, releaseTurnSlot: () => active-- },
      state,
    });

    // 1. Regular video -> lowest_first
    delete process.env.GEMINI_REFERENCE_VIDEO_HIGH_FIRST;
    let rr = makeFakeReqRes();
    await executor.executeVideoGeneration(rr.req, rr.res, { prompt: 'plain video', model: 'omni-1.2' });
    assert.equal(poolCalls[0].preferTierOrder, 'lowest_first');

    // 2. Reference video -> high_first
    rr = makeFakeReqRes();
    await executor.executeVideoGeneration(rr.req, rr.res, {
      prompt: 'ref video',
      model: 'omni-1.2',
      videos: [TINY_MP4_DATA_URL],
    });
    assert.equal(poolCalls[1].preferTierOrder, 'high_first');

    // 3. Disabled via env -> lowest_first
    process.env.GEMINI_REFERENCE_VIDEO_HIGH_FIRST = '0';
    rr = makeFakeReqRes();
    await executor.executeVideoGeneration(rr.req, rr.res, {
      prompt: 'ref video disabled',
      model: 'omni-1.2',
      videos: [TINY_MP4_DATA_URL],
    });
    assert.equal(poolCalls[2].preferTierOrder, 'lowest_first');

    // 4. Redacted error log does not contain email/token/cookie
    delete process.env.GEMINI_REFERENCE_VIDEO_HIGH_FIRST;
    const failingPool = {
      run: async (_opts, fn) => fn(accountsList[1].id, {}),
    };
    const failExec = createMediaExecutor({
      store: { settings: () => ({ maxConcurrent: 4, timeoutMs: 30000, maxPromptBytes: 0, maxRequestImages: 8 }) },
      accounts: makeFakeAccounts(accountsList),
      provider: { blobCache: null },
      pool: failingPool,
      openTurn: () => { throw Object.assign(new Error('quota boom'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429, grpcStatus: 8, downgradeReason: 2, generationCommitted: false }); },
      uploadImages: async (_tok, imgs) => imgs.map((_, i) => ({ blobId: `b_${i}`, mimeType: 'video/mp4' })),
      downloadGeneratedImage: async () => { throw new Error('unused'); },
      downloadGeneratedMusic: async () => { throw new Error('unused'); },
      downloadGeneratedVideo: async () => ({ data: TINY_MP4, mimeType: 'video/mp4', filename: 'out.mp4' }),
      pollVideoTurn: async () => { throw new Error('unused'); },
      videoPollIntervalMs: 10,
      effectiveDeleteConversation: async () => ({ ok: true }),
      assertPromptByteLimit: () => {},
      slotControls: { acquireTurnSlot: () => active++, releaseTurnSlot: () => active-- },
      state,
    });
    rr = makeFakeReqRes();
    await assert.rejects(() => failExec.executeVideoGeneration(rr.req, rr.res, {
      prompt: 'ref fail',
      model: 'omni-1.2',
      videos: [TINY_MP4_DATA_URL],
    }));

    assert.ok(logged.length >= 1);
    const joined = logged.join('\n');
    assert.match(joined, /"event":"media_attempt_error"/);
    assert.match(joined, /"tier":"pro"/);
    assert.match(joined, /"downgradeReason":2/);
    assert.doesNotMatch(joined, /@example\.com/);
    assert.doesNotMatch(joined, /secret-token-/);
    assert.doesNotMatch(joined, /cookie/i);
  } finally {
    console.warn = origWarn;
    if (prevEnv === undefined) delete process.env.GEMINI_REFERENCE_VIDEO_HIGH_FIRST;
    else process.env.GEMINI_REFERENCE_VIDEO_HIGH_FIRST = prevEnv;
  }
});
