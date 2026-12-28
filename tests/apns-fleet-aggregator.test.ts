import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { deriveWorkStage, type WorkItem } from '../src/work-items.js';
const {
  buildLiveActivityEndPayload,
  buildLiveActivityStartPayload,
  buildLiveActivityUpdatePayload,
  canonicalJsonStringify,
  computeAccountHash,
  computeSessionTag,
  fitFleetStateToBudget,
  mapWorkStageToFleetKind,
  truncateGraphemeAndBytes,
  utf8ByteLength,
  validateLiveActivityAttributes,
} = await import('../src/apns-fleet-aggregator.js');

describe('Fleet wire contract', () => {
  test('accountHash & bindingTag exact cross-platform test vectors', () => {
    expect(computeAccountHash('https://example.com', 'u42')).toBe(
      '096ef27f70ecc78e',
    );
    expect(computeSessionTag('device', 'session')).toBe('04505ada21ccb043');
  });
  test('all 6 canonical recursive sorted-key Golden Fixtures match exact RFC-0002 byte counts and builders', () => {
    const goldenPath = path.resolve('tests/fixtures/apns-fleet-golden.json');
    const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as {
      expectedBytes: Record<string, number>;
      attributes: any;
      attributesMaxEpoch: any;
      sampleState: any;
      fixtures: Record<
        string,
        { canonical: string; bytes: number; payload: any }
      >;
    };

    const attrCheck = validateLiveActivityAttributes(golden.attributes);
    expect(attrCheck.ok).toBe(true);
    if (attrCheck.ok) expect(attrCheck.bytes).toBe(152);

    const attrMaxCheck = validateLiveActivityAttributes(
      golden.attributesMaxEpoch,
    );
    expect(attrMaxCheck.ok).toBe(true);
    if (attrMaxCheck.ok) expect(attrMaxCheck.bytes).toBe(160);

    // Out-of-range privacyEpoch rejected.
    expect(
      validateLiveActivityAttributes({
        ...golden.attributes,
        privacyEpoch: 1_000_000_000,
      }).ok,
    ).toBe(false);

    expect(utf8ByteLength(canonicalJsonStringify(golden.sampleState))).toBe(
      389,
    );

    const builtStart = buildLiveActivityStartPayload({
      attributes: golden.attributes,
      state: golden.sampleState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtStart.ok).toBe(true);
    if (builtStart.ok) {
      expect(builtStart.bytes).toBe(795);
      expect(builtStart.json).toBe(golden.fixtures['start.json']!.canonical);
    }

    const builtUpdate = buildLiveActivityUpdatePayload({
      state: golden.sampleState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtUpdate.ok).toBe(true);
    if (builtUpdate.ok) {
      expect(builtUpdate.bytes).toBe(500);
      expect(builtUpdate.json).toBe(golden.fixtures['update.json']!.canonical);
    }

    const builtEnd = buildLiveActivityEndPayload({
      state: golden.fixtures['end.json']!.payload.aps['content-state'],
      timestampSec: 1766880300,
      dismissalDateSec: 1766880480,
    });
    expect(builtEnd.ok).toBe(true);
    if (builtEnd.ok) {
      expect(builtEnd.bytes).toBe(221);
      expect(builtEnd.json).toBe(golden.fixtures['end.json']!.canonical);
    }

    const redState =
      golden.fixtures['redacted-start.json']!.payload.aps['content-state'];
    const builtRedStart = buildLiveActivityStartPayload({
      attributes: golden.attributes,
      state: redState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtRedStart.ok).toBe(true);
    if (builtRedStart.ok) {
      expect(builtRedStart.bytes).toBe(513);
      expect(builtRedStart.json).toBe(
        golden.fixtures['redacted-start.json']!.canonical,
      );
    }

    const builtRedUpdate = buildLiveActivityUpdatePayload({
      state: redState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtRedUpdate.ok).toBe(true);
    if (builtRedUpdate.ok) {
      expect(builtRedUpdate.bytes).toBe(220);
      expect(builtRedUpdate.json).toBe(
        golden.fixtures['redacted-update.json']!.canonical,
      );
    }

    const maxFixture = golden.fixtures['max-budget-start.json']!;
    const builtMaxStart = buildLiveActivityStartPayload({
      attributes: golden.attributes,
      state: maxFixture.payload.aps['content-state'],
      timestampSec: 4102444800,
      staleDateSec: 4102445100,
      alert: maxFixture.payload.aps.alert,
    });
    expect(builtMaxStart.ok).toBe(true);
    if (builtMaxStart.ok) {
      expect(builtMaxStart.bytes).toBe(3479);
      expect(
        utf8ByteLength(canonicalJsonStringify(builtMaxStart.contentState)),
      ).toBe(3072);
      expect(builtMaxStart.json).toBe(maxFixture.canonical);
    }

    // Immediate dismissal-date emitted when no done/failed outcome exists.
    const immediateEnd = buildLiveActivityEndPayload({
      state: {
        v: 2,
        rev: 5,
        eventTs: 1766880300,
        needsYou: 0,
        working: 0,
        failed: 0,
        done: 0,
        redacted: true,
        items: [],
      },
      timestampSec: 1766880300,
    });
    expect(immediateEnd.ok).toBe(true);
    if (immediateEnd.ok) {
      expect(JSON.parse(immediateEnd.json).aps['dismissal-date']).toBe(
        1766880300,
      );
    }

    // CJK + ZWJ grapheme truncation never splits surrogates or exceeds UTF-8 byte cap.
    const zwj = '👨‍👩‍👧‍👦中文测试表情'.repeat(15);
    const trimmed = truncateGraphemeAndBytes(zwj, 12, 32);
    expect(utf8ByteLength(trimmed)).toBeLessThanOrEqual(32);
    expect(trimmed.endsWith('…')).toBe(true);

    // 5-stage trimmer brings oversized state under 3072 B.
    const hugeState = {
      v: 2,
      rev: 10,
      eventTs: 1766880000,
      needsYou: 1,
      working: 3,
      failed: 0,
      done: 0,
      redacted: false,
      items: [0, 1, 2, 3].map((i) => ({
        id: `wf:very-long-workspace-identifier-${i}`,
        kind: 'working' as const,
        title: `中文任务标题-${i}-` + '超长标题内容'.repeat(20),
        place: '超长工作区名称'.repeat(20),
        detail: '超长详情说明包含引号"和换行\n与👨‍👩‍👧‍👦'.repeat(20),
        workflowPhase: '阶段名称'.repeat(10),
        deepLink: `happyclaw://session?workspace=w${i}&id=s${i}`,
      })),
    };
    const fitted = fitFleetStateToBudget(hugeState, 400);
    expect(utf8ByteLength(canonicalJsonStringify(fitted))).toBeLessThanOrEqual(
      400,
    );
  });

  test('WorkStage 7-state mapping via deriveWorkStage never maps blocked to approval', () => {
    const base: Pick<
      WorkItem,
      | 'status'
      | 'attention'
      | 'lastReport'
      | 'mandate'
      | 'approvedAt'
      | 'outcome'
      | 'endedAt'
    > = {
      status: 'open',
      attention: null,
      lastReport: null,
      mandate: {
        strength: 'inferred',
        requesterImId: null,
        requesterName: null,
        requesterListed: false,
        requesterIsOwner: false,
        matchedRules: [],
        settingsVersion: 1,
        writable: false,
      },
      approvedAt: null,
      outcome: null,
      endedAt: null,
    };
    const nowMs = Date.parse('2026-12-28T00:05:00.000Z');

    const approvalItem = { ...base, lastReport: 'ready' as const };
    expect(deriveWorkStage(approvalItem)).toBe('approval');
    expect(mapWorkStageToFleetKind('approval', approvalItem, nowMs)).toBe(
      'approval',
    );

    const blockedItem = { ...base, lastReport: 'blocked' as const };
    expect(deriveWorkStage(blockedItem)).toBe('blocked');
    expect(mapWorkStageToFleetKind('blocked', blockedItem, nowMs)).toBe(
      'blocked',
    );

    const answerItem = { ...base, attention: 'Which branch?' };
    expect(deriveWorkStage(answerItem)).toBe('answer');
    expect(mapWorkStageToFleetKind('answer', answerItem, nowMs)).toBe(
      'question',
    );

    expect(mapWorkStageToFleetKind('failed', base, nowMs)).toBe('failed');
    expect(mapWorkStageToFleetKind('working', base, nowMs)).toBe('working');
    expect(mapWorkStageToFleetKind('idle', base, nowMs)).toBeNull();

    // Ended within 3m: completed -> done, failed -> failed; > 3m -> null.
    expect(
      mapWorkStageToFleetKind(
        'ended',
        { outcome: 'completed', endedAt: '2026-12-28T00:03:00.000Z' },
        nowMs,
      ),
    ).toBe('done');
    expect(
      mapWorkStageToFleetKind(
        'ended',
        { outcome: 'failed', endedAt: '2026-12-28T00:03:00.000Z' },
        nowMs,
      ),
    ).toBe('failed');
    expect(
      mapWorkStageToFleetKind(
        'ended',
        { outcome: 'completed', endedAt: '2026-12-28T00:00:00.000Z' },
        nowMs,
      ),
    ).toBeNull();
  });
});
