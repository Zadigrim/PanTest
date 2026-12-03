import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { authorizePassportMutation } from '@/lib/roles/require-flag'
import type { SpendTier } from '@/lib/design/types'

/**
 * POST /api/verify-spend
 *
 * Backend for the designer's "✨ Verify with AI" spend check
 * (PassportSettingsPanel). Estimates per-person spend for a passport
 * from its stops and compares against the creator's requested tier.
 *
 * Two modes, honest about which ran (invariant #6 — honest data):
 *
 *   1. DETERMINISTIC (always available) — sums the per-stop
 *      `stops.expected_spend_tier` ranges (migration 047) into a
 *      per-person low/high and maps the midpoint onto the
 *      passport-level SpendTier buckets. The reasoning string states
 *      plainly that it is a sum of the creator's own per-stop tiers.
 *
 *   2. AI-ENHANCED (when ANTHROPIC_API_KEY is configured) — sends
 *      stop names/context plus the deterministic numbers to the
 *      Claude API for a sanity-checked estimate with per-stop notes.
 *      Any API failure falls back to mode 1 — the button never
 *      breaks because the AI is unavailable.
 *
 * Writes a `spend_verification_log` row (best-effort; the client
 * updates `creator_decision` on that row afterwards). Log failure
 * never fails the request — the log is telemetry, not the product.
 *
 * Response shape matches PassportSettingsPanel's VerifyResult.
 */

// ---------------------------------------------------------------------------
// Tier vocabulary
// ---------------------------------------------------------------------------

/** Per-stop tiers (migration 047) → per-person dollar range. The
 * open-ended 50_plus is capped at an assumed $120 for arithmetic;
 * the per-stop note says so. */
const STOP_TIER_RANGE: Record<string, { low: number; high: number; note: string }> = {
  free: { low: 0, high: 0, note: 'No cost' },
  under_5: { low: 0, high: 5, note: 'Under $5' },
  '5_to_15': { low: 5, high: 15, note: '$5–$15' },
  '15_to_50': { low: 15, high: 50, note: '$15–$50' },
  '50_plus': { low: 50, high: 120, note: '$50+ (open-ended; counted as $50–$120)' },
}

const PASSPORT_TIERS: SpendTier[] = [
  'free',
  'under_15',
  '15_50',
  '50_150',
  '150_500',
  '500_plus',
]

function tierForRange(low: number, high: number): SpendTier {
  if (high <= 0) return 'free'
  const mid = (low + high) / 2
  if (mid < 15) return 'under_15'
  if (mid < 50) return '15_50'
  if (mid < 150) return '50_150'
  if (mid < 500) return '150_500'
  return '500_plus'
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface StopRow {
  name: string
  expected_spend_tier: string | null
  address_city: string | null
  experience_type: string | null
  learning_objective: string | null
}

interface PerStopEstimate {
  name: string
  estimated_low: number
  estimated_high: number
  note: string
}

interface VerifyResult {
  suggested_tier: SpendTier
  range_low: number
  range_high: number
  reasoning: string
  per_stop: PerStopEstimate[]
  tier_match: boolean
  requested_tier: SpendTier
}

// ---------------------------------------------------------------------------
// Deterministic estimator
// ---------------------------------------------------------------------------

function deterministicEstimate(
  stops: StopRow[],
  requestedTier: SpendTier,
): VerifyResult {
  let low = 0
  let high = 0
  let unspecified = 0

  const per_stop: PerStopEstimate[] = stops.map((s) => {
    const range = s.expected_spend_tier
      ? STOP_TIER_RANGE[s.expected_spend_tier]
      : undefined
    if (!range) {
      unspecified += 1
      return {
        name: s.name,
        estimated_low: 0,
        estimated_high: 0,
        note: 'No spend tier set — not counted',
      }
    }
    low += range.low
    high += range.high
    return {
      name: s.name,
      estimated_low: range.low,
      estimated_high: range.high,
      note: range.note,
    }
  })

  const suggested = tierForRange(low, high)
  const parts = [
    `Summed from your per-stop spend tiers across ${stops.length} stop${stops.length === 1 ? '' : 's'}: roughly $${low}–$${high} per person.`,
  ]
  if (unspecified > 0) {
    parts.push(
      `${unspecified} stop${unspecified === 1 ? ' has' : 's have'} no spend tier set and ${unspecified === 1 ? 'was' : 'were'} not counted — the real total may be higher.`,
    )
  }
  return {
    suggested_tier: suggested,
    range_low: low,
    range_high: high,
    reasoning: parts.join(' '),
    per_stop,
    tier_match: suggested === requestedTier,
    requested_tier: requestedTier,
  }
}

// ---------------------------------------------------------------------------
// Optional AI enhancement
// ---------------------------------------------------------------------------

async function aiEstimate(
  passportTitle: string,
  spendNote: string | null,
  stops: StopRow[],
  requestedTier: SpendTier,
  baseline: VerifyResult,
): Promise<VerifyResult | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return null

  const stopLines = stops
    .map((s, i) => {
      const bits = [s.name]
      if (s.address_city) bits.push(s.address_city)
      if (s.experience_type) bits.push(s.experience_type)
      if (s.expected_spend_tier) bits.push(`creator tier: ${s.expected_spend_tier}`)
      if (s.learning_objective) bits.push(s.learning_objective.slice(0, 120))
      return `${i + 1}. ${bits.join(' · ')}`
    })
    .join('\n')

  const prompt = [
    `You are estimating realistic per-person spend for a location-visit "passport" (a themed set of real-world stops).`,
    `Passport: "${passportTitle}"${spendNote ? ` — creator note: "${spendNote}"` : ''}`,
    `Creator's claimed overall tier: ${requestedTier}`,
    `Arithmetic baseline from the creator's own per-stop tiers: $${baseline.range_low}–$${baseline.range_high} per person.`,
    ``,
    `Stops:`,
    stopLines,
    ``,
    `Estimate a realistic per-person USD range for completing the whole passport (typical visitor, not extremes). Respond with ONLY a JSON object, no other text:`,
    `{"range_low": number, "range_high": number, "reasoning": "2-3 sentences", "per_stop": [{"name": string, "estimated_low": number, "estimated_high": number, "note": "short"}]}`,
  ].join('\n')

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 25_000)
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_SPEND_MODEL ?? 'claude-haiku-5-5',
        max_tokens: 1500,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) {
      console.warn('[verify-spend] AI call failed:', res.status, await res.text())
      return null
    }
    const body = await res.json()
    const text: string = body?.content?.[0]?.text ?? ''
    const jsonMatch = text.match(/\{[\s\S]*\}/)
    if (!jsonMatch) return null
    const parsed = JSON.parse(jsonMatch[0])

    const lowN = Number(parsed.range_low)
    const highN = Number(parsed.range_high)
    if (!Number.isFinite(lowN) || !Number.isFinite(highN) || lowN < 0 || highN < lowN) {
      return null
    }
    const low = Math.round(lowN)
    const high = Math.round(highN)

    const per_stop: PerStopEstimate[] = Array.isArray(parsed.per_stop)
      ? parsed.per_stop.slice(0, stops.length).map((p: Record<string, unknown>) => ({
          name: String(p?.name ?? '').slice(0, 120),
          estimated_low: Math.max(0, Math.round(Number(p?.estimated_low) || 0)),
          estimated_high: Math.max(0, Math.round(Number(p?.estimated_high) || 0)),
          note: String(p?.note ?? '').slice(0, 200),
        }))
      : baseline.per_stop

    const suggested = tierForRange(low, high)
    return {
      suggested_tier: suggested,
      range_low: low,
      range_high: high,
      reasoning: String(parsed.reasoning ?? '').slice(0, 1000) || baseline.reasoning,
      per_stop,
      tier_match: suggested === requestedTier,
      requested_tier: requestedTier,
    }
  } catch (e) {
    console.warn('[verify-spend] AI estimate error, using deterministic fallback:', e)
    return null
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const {
    data: { user },
    error: authErr,
  } = await supabase.auth.getUser()
  if (authErr || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: { passportId?: string; requestedTier?: string }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const { passportId, requestedTier } = body
  if (!passportId || !requestedTier || !PASSPORT_TIERS.includes(requestedTier as SpendTier)) {
    return NextResponse.json(
      { error: 'passportId and a valid requestedTier are required' },
      { status: 400 },
    )
  }

  const { data: passport, error: pErr } = await supabase
    .from('passports')
    .select('id, title, creator_id, proprietor_id, expected_spend_note')
    .eq('id', passportId)
    .maybeSingle()
  if (pErr || !passport) {
    return NextResponse.json({ error: 'Passport not found' }, { status: 404 })
  }

  const role = await authorizePassportMutation(supabase, passport, user.id)
  if (role === 'denied') {
    return NextResponse.json({ error: 'Not permitted for this passport' }, { status: 403 })
  }

  // Stops via pages (stops have no passport_id of their own).
  const { data: pages } = await supabase
    .from('passport_pages')
    .select('id')
    .eq('passport_id', passportId)
  const pageIds = (pages ?? []).map((p) => p.id)

  let stops: StopRow[] = []
  if (pageIds.length > 0) {
    const { data } = await supabase
      .from('stops')
      .select('name, expected_spend_tier, address_city, experience_type, learning_objective')
      .in('page_id', pageIds)
      .order('stop_order', { ascending: true })
    stops = (data as StopRow[] | null) ?? []
  }
  if (stops.length === 0) {
    return NextResponse.json(
      { error: 'This passport has no stops yet — add stops before verifying spend.' },
      { status: 422 },
    )
  }

  const baseline = deterministicEstimate(stops, requestedTier as SpendTier)
  const result =
    (await aiEstimate(
      passport.title ?? 'Untitled passport',
      passport.expected_spend_note ?? null,
      stops,
      requestedTier as SpendTier,
      baseline,
    )) ?? baseline

  // Best-effort log; the client updates creator_decision on this row.
  // RLS (spend_log_own) limits inserts to the creator — an
  // institution employee's run simply goes unlogged.
  try {
    await supabase.from('spend_verification_log').insert({
      passport_id: passportId,
      requested_tier: requestedTier,
      ai_suggested_range_low: result.range_low,
      ai_suggested_range_high: result.range_high,
      ai_reasoning: result.reasoning,
    })
  } catch (e) {
    console.warn('[verify-spend] log insert failed (non-fatal):', e)
  }

  return NextResponse.json(result)
}
