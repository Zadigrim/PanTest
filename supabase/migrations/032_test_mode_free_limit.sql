-- Migration 032: creator test mode + launch free-passport limit
--
-- Three concerns, one change set (they all live in the acquisition
-- path, so they ship together):
--
-- 1. CREATOR TEST MODE. `passports.test_mode` (boolean) marks a
--    draft the creator wants to experience on their own phone as a
--    collector. It is NOT a lifecycle status — the status vocabulary
--    stays `draft | published | archived` (CLAUDE.md invariant 9);
--    test_mode is a creator-only visibility flag, precedent is_demo /
--    is_okuji_official. The creator acquires their own test passport
--    through ensure_collector_passport with p_test => true, and the
--    row is marked `collector_passports.acquired_test` (mirroring
--    acquired_demo) so test copies are distinguishable from real
--    holdings everywhere, excludable from operator counts, and
--    cleanly resettable.
--
-- 2. LAUNCH FREE-PASSPORT LIMIT. A collector's first FIVE free
--    passports acquire unconditionally. From the sixth onward, a
--    free passport acquires only within 50 miles (80,467 m) of one
--    of its located stops — the caller passes p_lat/p_lng, which are
--    used for the ST_DWithin check and NEVER stored or logged
--    (momentary-location privacy rule). Paid passports are never
--    limited. Demo and test acquisitions neither count toward nor
--    are subject to the limit. Passports with NO located stops
--    (honor-only reading programs — Event/Activity stops have no
--    location BY DESIGN) are exempt from the distance gate but their
--    acquisitions still count toward the five.
--
-- 3. ACQUISITION WINDOW. `passports.acquisition_closes_at`
--    (timestamptz, nullable): when set and in the past, new real
--    acquisitions are refused ('acquisition_closed'). Built now so
--    the okuji-official city demos can be given a 2027 cutoff with a
--    single UPDATE later; NULL (default) = no window, nothing
--    changes. Existing holders are untouched (acquisitions are
--    preserved forever — invariant 1).
--
-- Also: HARDENING. collector_passports had a single FOR ALL
-- self-policy, which let a tampered client INSERT its own rows
-- directly — bypassing the payment gate in ensure_collector_passport
-- and any limit added here. Replaced with SELECT + UPDATE self
-- policies only (the app legitimately reads rows and self-updates
-- last_correction_dismissed_at). INSERT and DELETE now have no
-- policy and are refused for JWT callers; the SECURITY DEFINER RPC
-- and service-role writes are unaffected. Zero users — safe to
-- tighten now.
--
-- Error tokens the mobile client matches on (keep stable):
--   'free_limit_location_required' — 6th+ free passport, no coords passed
--   'free_limit_too_far'           — 6th+ free passport, >50 mi from every located stop
--   'acquisition_closed'           — acquisition_closes_at is in the past

-- ── 1. Columns ──────────────────────────────────────────────────────────────

ALTER TABLE public.passports
  ADD COLUMN IF NOT EXISTS test_mode boolean NOT NULL DEFAULT false;

ALTER TABLE public.passports
  ADD COLUMN IF NOT EXISTS acquisition_closes_at timestamptz;

ALTER TABLE public.collector_passports
  ADD COLUMN IF NOT EXISTS acquired_test boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.passports.test_mode IS
  'Creator-only visibility flag: draft appears in the creator''s own mobile Testing shelf. Not a lifecycle status.';
COMMENT ON COLUMN public.passports.acquisition_closes_at IS
  'When set and past, new acquisitions are refused (acquisition_closed). Existing holders unaffected.';
COMMENT ON COLUMN public.collector_passports.acquired_test IS
  'Row created by the creator testing their own passport (p_test). Excluded from free-limit counts and operator surfaces.';

-- ── 2. collector_passports: close the direct-INSERT hole ────────────────────

DROP POLICY IF EXISTS collector_passports_own ON public.collector_passports;

CREATE POLICY collector_passports_select_own
  ON public.collector_passports FOR SELECT
  USING (user_id = (SELECT auth.uid()));

-- Self-UPDATE stays: the app writes last_correction_dismissed_at on
-- its own rows (see mobile passport viewer / dismiss-correction flow).
CREATE POLICY collector_passports_update_own
  ON public.collector_passports FOR UPDATE
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

-- No INSERT policy, no DELETE policy: JWT callers cannot create or
-- destroy holdings directly. All acquisition flows through
-- ensure_collector_passport (SECURITY DEFINER) or service role.

-- ── 3. ensure_collector_passport v3 ─────────────────────────────────────────
-- New optional args; the deployed 3-arg mobile client keeps working
-- (PostgREST resolves named args against the defaults). The old
-- signature is dropped so the overload can't be ambiguous.

DROP FUNCTION IF EXISTS public.ensure_collector_passport(uuid, uuid, boolean);

CREATE OR REPLACE FUNCTION public.ensure_collector_passport(
  p_user_id     uuid,
  p_passport_id uuid,
  p_demo        boolean          DEFAULT false,
  p_test        boolean          DEFAULT false,
  p_lat         double precision DEFAULT NULL,
  p_lng         double precision DEFAULT NULL
)
RETURNS TABLE(id uuid, copy_number integer, expires_at timestamp with time zone, acquired_at timestamp with time zone, is_new boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_catalog'
AS $function$
DECLARE
  v_existing       public.collector_passports%ROWTYPE;
  v_allocated      integer;
  v_duration       integer;
  v_expires_at     timestamptz;
  v_now            timestamptz := now();
  v_new            public.collector_passports%ROWTYPE;
  v_cred_type      text;
  v_target_count   integer;
  v_price_cents    integer;
  v_creator        uuid;
  v_closes_at      timestamptz;
  v_demo_acquire   boolean := false;
  v_free_count     integer;
  v_located_stops  integer;
BEGIN
  -- Identity: a JWT caller may only acquire for themselves. auth.uid()
  -- IS NULL = service-role / direct SQL (seeding) — trusted.
  IF auth.uid() IS NOT NULL AND p_user_id <> auth.uid() THEN
    RAISE EXCEPTION 'callers may only acquire passports for themselves'
      USING ERRCODE = '42501';
  END IF;

  -- Idempotent fast-path: existing row.
  SELECT * INTO v_existing
    FROM public.collector_passports
   WHERE user_id = p_user_id
     AND passport_id = p_passport_id;

  IF FOUND THEN
    id          := v_existing.id;
    copy_number := v_existing.copy_number;
    expires_at  := v_existing.expires_at;
    acquired_at := v_existing.acquired_at;
    is_new      := false;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT p.expiry_duration_days, p.credential_type, p.consumable_target_count,
         COALESCE(p.price_cents, 0), p.creator_id, p.acquisition_closes_at
    INTO v_duration, v_cred_type, v_target_count, v_price_cents, v_creator, v_closes_at
    FROM public.passports p
   WHERE p.id = p_passport_id;

  -- Test gate: a test acquisition is the creator experiencing their own
  -- passport as a collector. Creator (or service role) only; skips the
  -- payment gate (testing your own paid draft is fine — the row is
  -- marked and excluded from real holdings), the acquisition window,
  -- and the free limit.
  IF p_test THEN
    IF auth.uid() IS NOT NULL AND auth.uid() <> v_creator THEN
      RAISE EXCEPTION 'test acquisition is for the passport creator only'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    -- Acquisition window (real acquisitions only; demo is a sales tool
    -- and stays open to authorized demo users).
    IF v_closes_at IS NOT NULL AND v_now > v_closes_at AND NOT p_demo THEN
      RAISE EXCEPTION 'acquisition_closed'
        USING ERRCODE = 'P0001';
    END IF;

    -- Payment gate (server-side). Paid passports acquire here ONLY as an
    -- explicit, authorized demo acquisition; real purchases come through
    -- the payment rail, which writes via service role with p_demo false
    -- after charging. The demo intent must be explicit (p_demo) so an
    -- authorized user with demo mode OFF still can't acquire paid
    -- passports free by accident.
    IF v_price_cents > 0 THEN
      IF NOT p_demo THEN
        IF auth.uid() IS NOT NULL THEN
          RAISE EXCEPTION 'payment required'
            USING ERRCODE = '42501';
        END IF;
        -- service-role path: legitimate post-payment grant, not demo.
      ELSE
        IF auth.uid() IS NOT NULL AND NOT public.is_demo_authorized() THEN
          RAISE EXCEPTION 'demo acquisition requires demo authorization'
            USING ERRCODE = '42501';
        END IF;
        v_demo_acquire := true;
      END IF;
    ELSIF p_demo THEN
      -- Free passport acquired while demo mode is on: still mark it, so
      -- a demo session leaves no unmarked rows.
      IF auth.uid() IS NOT NULL AND NOT public.is_demo_authorized() THEN
        RAISE EXCEPTION 'demo acquisition requires demo authorization'
          USING ERRCODE = '42501';
      END IF;
      v_demo_acquire := true;
    END IF;

    -- Launch free-passport limit (JWT callers, real free acquisitions
    -- only). First five free passports are unconditional; from the
    -- sixth, the caller must be within 50 miles (80,467 m) of one of
    -- the passport's located stops. p_lat/p_lng are used for this one
    -- check and never stored. Passports with no located stops
    -- (honor-only programs) are exempt from the distance gate but
    -- still count toward the five.
    IF auth.uid() IS NOT NULL AND NOT v_demo_acquire AND v_price_cents = 0 THEN
      SELECT count(*) INTO v_free_count
        FROM public.collector_passports cp
        JOIN public.passports pp ON pp.id = cp.passport_id
       WHERE cp.user_id = p_user_id
         AND COALESCE(pp.price_cents, 0) = 0
         AND NOT cp.acquired_demo
         AND NOT cp.acquired_test;

      IF v_free_count >= 5 THEN
        SELECT count(*) INTO v_located_stops
          FROM public.stops s
          JOIN public.passport_pages pg ON pg.id = s.page_id
         WHERE pg.passport_id = p_passport_id
           AND s.lat IS NOT NULL
           AND s.lng IS NOT NULL;

        IF v_located_stops > 0 THEN
          IF p_lat IS NULL OR p_lng IS NULL THEN
            RAISE EXCEPTION 'free_limit_location_required'
              USING ERRCODE = 'P0001';
          END IF;

          IF NOT EXISTS (
            SELECT 1
              FROM public.stops s
              JOIN public.passport_pages pg ON pg.id = s.page_id
             WHERE pg.passport_id = p_passport_id
               AND s.lat IS NOT NULL
               AND s.lng IS NOT NULL
               AND ST_DWithin(
                     ST_SetSRID(ST_MakePoint(s.lng, s.lat), 4326)::geography,
                     ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography,
                     80467
                   )
          ) THEN
            RAISE EXCEPTION 'free_limit_too_far'
              USING ERRCODE = 'P0001';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  -- New acquisition path.
  v_allocated := public.allocate_copy_number(p_passport_id);

  IF v_duration IS NOT NULL THEN
    v_expires_at := v_now + make_interval(days => v_duration);
  ELSE
    v_expires_at := NULL;
  END IF;

  INSERT INTO public.collector_passports
    (user_id, passport_id, acquired_at, copy_number, expires_at, acquired_demo, acquired_test)
  VALUES
    (p_user_id, p_passport_id, v_now, v_allocated, v_expires_at, v_demo_acquire, p_test)
  RETURNING * INTO v_new;

  -- Consumable side-effect: seed the first card_instance. Refuses
  -- if the design doesn't carry a target count — that field is
  -- the M4 designer's commitment to a card length, not something
  -- we should silently default away.
  IF v_cred_type = 'consumable' THEN
    IF v_target_count IS NULL THEN
      RAISE EXCEPTION 'consumable passport missing consumable_target_count'
        USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.card_instances
      (collector_passport_id, sequence, target_count, reissue_on_completion)
    VALUES
      (v_new.id, 1, v_target_count, true);
  END IF;

  id          := v_new.id;
  copy_number := v_new.copy_number;
  expires_at  := v_new.expires_at;
  acquired_at := v_new.acquired_at;
  is_new      := true;
  RETURN NEXT;
  RETURN;
END;
$function$;

REVOKE ALL ON FUNCTION public.ensure_collector_passport(uuid, uuid, boolean, boolean, double precision, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ensure_collector_passport(uuid, uuid, boolean, boolean, double precision, double precision) TO authenticated, service_role;
