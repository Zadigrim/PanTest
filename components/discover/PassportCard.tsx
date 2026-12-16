// Passport card — shared between Catalogue and Nearby on Discover.
//
// One source of truth for the discovery-card visual. Mutating the
// look (palette, pill copy, size) belongs here, not at the call
// sites. The optional `nearbyInfo` prop adds the discovery-specific
// "nearest stop / N stops nearby" line above the pricing pill;
// when absent the card renders exactly as it did inside
// CatalogueMode.

import React from 'react'
import { View, Text, TouchableOpacity, StyleSheet, Alert } from 'react-native'
// expo-image (already a dependency) keeps a memory + disk cache on the device,
// so remote cover art is stored on the phone and survives app restarts.
import { Image } from 'expo-image'
import { router } from 'expo-router'
import { getCurrentUser } from '../../lib/supabase'
import { acquirePassport } from '../../hooks/usePassport'
import { useDemoContext } from '../../contexts/DemoContext'
import { palette } from '../../lib/colors'
import type { Passport } from '../../types'

const NAVY = palette.navy
const GOLD = palette.accent
const GREEN = palette.green
const CREAM = palette.cream
// Catalogue sizing: covers + card text run ~20% larger than the original
// 148x210 so the front-cover art reads clearly on the shelf. The shelf is a
// horizontal ScrollView, so wider cards scroll rather than clip.
export const CARD_W = 178
// The poster fills the top at the cover-thumbnail aspect (280x398) so the whole
// cover — including its baked title, which may sit at the top OR the bottom of
// the art — shows uncropped. Acquire controls live in a footer below the poster,
// never over it, so the title is never hidden behind the pill or CTA.
const POSTER_H = Math.round((CARD_W * 398) / 280)
export const CARD_H = POSTER_H + 46

export type CardState = 'owned' | 'free' | 'paid'

export function cardState(passport: Passport, ownedIds: Set<string>): CardState {
  if (ownedIds.has(passport.id)) return 'owned'
  if (passport.is_free) return 'free'
  return 'paid'
}

export interface NearbyInfo {
  /** Distance in METERS to the closest physical stop on this passport. */
  distanceM: number
  /** How many physical stops fall inside the user's search radius. */
  stopsInRadius: number
}

interface Props {
  passport: Passport
  state: CardState
  onAcquired: () => void
  /** When set, replaces the default state-driven CTA flow's
   *  bottom-of-card spacing with a small "nearest stop · N
   *  stops nearby" subline above the pricing pill. */
  nearbyInfo?: NearbyInfo
  /** Selection mode (Catalogue "Available" shelf). When onSelect is provided,
   *  tapping the card SELECTS it (the shelf header shows its title/subtitle and
   *  carries the Get/Open action) instead of acquiring or opening, the per-card
   *  footer action is hidden, and `selected` draws a ring around the card. */
  onSelect?: () => void
  selected?: boolean
}

export function PassportCard({ passport, state, onAcquired, nearbyInfo, onSelect, selected }: Props) {
  const selectable = !!onSelect
  const { demoActive } = useDemoContext()
  const handlePress = () => router.push(`/passport/${passport.id}`)

  const handleAcquire = async () => {
    const user = await getCurrentUser()
    if (!user) {
      router.push('/(auth)/login')
      return
    }
    // Premium passports can't be acquired in-app yet (no in-app purchase
    // rail). Neutral message — no steering to web checkout (Play policy).
    // Demo mode (server-authorized) acquires them as marked demo rows via
    // ensure_collector_passport's p_demo path instead.
    if (state === 'paid' && !demoActive) {
      Alert.alert('Premium passport', 'Premium passports aren’t available to acquire in the app yet.')
      return
    }
    const { error } = await acquirePassport(passport.id, user.id, { demo: demoActive })
    if (error) {
      Alert.alert('Couldn’t acquire', 'Please try again in a moment.')
      return
    }
    onAcquired()
    router.push(`/passport/${passport.id}`)
  }

  return (
    <TouchableOpacity
      style={[styles.card, { backgroundColor: passport.cover_bg_color }, selected && styles.cardSelected]}
      onPress={selectable ? onSelect : state === 'owned' ? handlePress : handleAcquire}
      activeOpacity={0.88}
    >
      {/* Poster: the full front cover (kobo-rendered). Shown edge to edge at the
          cover aspect so the baked title is never cropped; the status pill is the
          only overlay and sits in the top-left corner over the sky. */}
      <View style={styles.poster}>
        {passport.cover_thumbnail ? (
          <Image
            source={{ uri: passport.cover_thumbnail }}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            cachePolicy="memory-disk"
          />
        ) : (
          <View style={styles.posterFallback}>
            <Text style={styles.cardEmblem}>{passport.cover_emblem ?? '🧭'}</Text>
            <Text style={styles.cardTitle} numberOfLines={3}>
              {passport.title}
            </Text>
          </View>
        )}
        <View style={styles.pillWrap}>
          {state === 'owned' && (
            <View style={styles.pillIssued}>
              <Text style={styles.pillIssuedText}>ISSUED</Text>
            </View>
          )}
          {state === 'free' && (
            <View style={styles.pillFree}>
              <Text style={styles.pillFreeText}>FREE</Text>
            </View>
          )}
          {state === 'paid' && (
            <View style={styles.pillPaid}>
              <Text style={styles.pillPaidText}>${(passport.price_cents / 100).toFixed(2)}</Text>
            </View>
          )}
        </View>
      </View>

      {/* Footer control bar — below the poster, so it never covers cover text.
          Hidden in selection mode: the shelf header carries the action there. */}
      {!selectable && (
        <View style={[styles.footer, state === 'owned' ? styles.footerOwned : styles.footerGet]}>
          {nearbyInfo && (
            <Text style={styles.nearbyLine} numberOfLines={1}>
              {formatNearby(nearbyInfo)}
            </Text>
          )}
          <Text style={state === 'owned' ? styles.ctaOpenText : styles.ctaGetText}>
            {state === 'owned' ? 'Open →' : state === 'free' ? 'Get' : 'Buy'}
          </Text>
        </View>
      )}
    </TouchableOpacity>
  )
}

function formatNearby({ distanceM, stopsInRadius }: NearbyInfo): string {
  const distLabel =
    distanceM < 1000
      ? `${Math.round(distanceM)} m`
      : `${(distanceM / 1000).toFixed(distanceM < 10_000 ? 1 : 0)} km`
  const stopWord = stopsInRadius === 1 ? 'stop' : 'stops'
  return `nearest ${distLabel} · ${stopsInRadius} ${stopWord} nearby`
}

const styles = StyleSheet.create({
  card: {
    width: CARD_W,
    borderRadius: 8,
    overflow: 'hidden',
    elevation: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    // Transparent border reserved so the selected ring doesn't shift layout.
    borderWidth: 2,
    borderColor: 'transparent',
  },
  cardSelected: { borderColor: GOLD },
  poster: {
    width: CARD_W,
    height: POSTER_H,
    position: 'relative',
  },
  posterFallback: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  cardEmblem: {
    fontSize: 38,
    marginBottom: 10,
    textAlign: 'center',
  },
  cardTitle: {
    fontFamily: 'serif',
    fontSize: 14,
    fontWeight: '700',
    color: CREAM,
    textAlign: 'center',
    lineHeight: 19,
    textShadowColor: 'rgba(0,0,0,0.5)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 2,
  },
  // Status pill — the only overlay on the poster. Top-left over the sky, on a
  // dark scrim so it reads over any cover art.
  pillWrap: { position: 'absolute', top: 8, left: 8, flexDirection: 'row' },
  pillIssued: {
    backgroundColor: 'rgba(13,27,42,0.6)',
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: `${GOLD}66`,
  },
  pillIssuedText: { fontSize: 10, color: GOLD, fontWeight: '700', letterSpacing: 1 },
  pillFree: {
    backgroundColor: 'rgba(13,27,42,0.6)',
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: `${GREEN}99`,
  },
  pillFreeText: { fontSize: 10, color: '#8fe3c2', fontWeight: '700', letterSpacing: 1 },
  pillPaid: {
    backgroundColor: 'rgba(13,27,42,0.6)',
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  pillPaidText: { fontSize: 10, color: CREAM, fontWeight: '700' },
  footer: {
    paddingVertical: 11,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerGet: { backgroundColor: GREEN },
  footerOwned: { backgroundColor: 'transparent', borderTopWidth: 1, borderTopColor: `${GOLD}44` },
  nearbyLine: {
    fontSize: 11,
    color: 'rgba(245,240,232,0.9)',
    marginBottom: 3,
    letterSpacing: 0.3,
  },
  ctaGetText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  ctaOpenText: { color: GOLD, fontWeight: '700', fontSize: 14 },
})

// Re-export NAVY so CatalogueMode (and any other consumers) can
// share the palette constants without re-importing.
export { NAVY }
