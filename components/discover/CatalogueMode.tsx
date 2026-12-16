// Catalogue mode — a "selected passport" detail header above a horizontal shelf
// of cover posters. Tapping a cover in the Available shelf selects it (ring),
// and the header shows that passport's title + subtitle and carries the
// Get/Buy/Open action, so people can tell what they've picked before acquiring.
import React, { useState } from 'react'
import { View, Text, ScrollView, StyleSheet, ActivityIndicator, TouchableOpacity, Alert } from 'react-native'
import { router } from 'expo-router'
import { usePublishedPassports, acquirePassport } from '../../hooks/usePassport'
import { getCurrentUser } from '../../lib/supabase'
import { useDemoContext } from '../../contexts/DemoContext'
import { PassportCard, cardState, NAVY, type CardState } from './PassportCard'
import { EmptyShelf } from '../ui/Illustrations'
import { palette } from '../../lib/colors'
import type { Passport } from '../../types'

const GOLD = palette.accent
const GREEN = palette.green

export default function CatalogueMode() {
  const { passports, ownedIds, loading, reload } = usePublishedPassports()
  const [selectedId, setSelectedId] = useState<string | null>(null)

  if (loading) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={GOLD} />
      </View>
    )
  }

  const available = passports.filter((p) => !ownedIds.has(p.id))
  const owned     = passports.filter((p) =>  ownedIds.has(p.id))
  // The selected passport drives the detail header. Default to the first
  // available one so the header is populated before the user taps anything.
  const selected = available.find((p) => p.id === selectedId) ?? available[0] ?? null

  function Shelf({ title, items, selectable }: { title: string; items: Passport[]; selectable?: boolean }) {
    if (items.length === 0) return null
    return (
      <View style={styles.shelf}>
        <Text style={styles.shelfTitle}>{title}</Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.shelfRow}
        >
          {items.map((p) => (
            <PassportCard
              key={p.id}
              passport={p}
              state={cardState(p, ownedIds)}
              onAcquired={reload}
              {...(selectable
                ? { onSelect: () => setSelectedId(p.id), selected: p.id === selected?.id }
                : {})}
            />
          ))}
        </ScrollView>
      </View>
    )
  }

  return (
    <ScrollView style={styles.container} showsVerticalScrollIndicator={false}>
      {selected && (
        <SelectedHeader passport={selected} state={cardState(selected, ownedIds)} onAcquired={reload} />
      )}
      <Shelf title="Available Passports" items={available} selectable />
      <Shelf title="My Collection"       items={owned} />
      {passports.length === 0 && (
        <View style={styles.empty}>
          <EmptyShelf width={200} />
          <Text style={styles.emptyText}>No passports available yet.</Text>
        </View>
      )}
    </ScrollView>
  )
}

// Detail header for the selected passport: title + subtitle + the acquire/open
// action. Mirrors PassportCard's acquire flow so the behaviour is identical.
function SelectedHeader({
  passport, state, onAcquired,
}: { passport: Passport; state: CardState; onAcquired: () => void }) {
  const { demoActive } = useDemoContext()

  const open = () => router.push(`/passport/${passport.id}`)
  const acquire = async () => {
    const user = await getCurrentUser()
    if (!user) {
      router.push('/(auth)/login')
      return
    }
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

  const label =
    state === 'owned' ? 'Open →'
    : state === 'free' ? 'Get'
    : `Buy $${(passport.price_cents / 100).toFixed(2)}`

  return (
    <View style={styles.selHeader}>
      <Text style={styles.selEyebrow}>SELECTED</Text>
      <Text style={styles.selTitle} numberOfLines={2}>{passport.title}</Text>
      {passport.description ? (
        <Text style={styles.selSub} numberOfLines={3}>{passport.description}</Text>
      ) : null}
      <TouchableOpacity
        style={[styles.selBtn, state === 'owned' && styles.selBtnOwned]}
        onPress={state === 'owned' ? open : acquire}
        activeOpacity={0.85}
      >
        <Text style={[styles.selBtnText, state === 'owned' && styles.selBtnTextOwned]}>{label}</Text>
      </TouchableOpacity>
    </View>
  )
}

const styles = StyleSheet.create({
  // Transparent so the Discover screen's interior field shows through.
  container: { flex: 1, backgroundColor: 'transparent' },
  centered:  { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 40 },

  // Selected-passport detail header.
  selHeader: { paddingHorizontal: 16, paddingTop: 18, paddingBottom: 2 },
  selEyebrow: { fontSize: 11, fontWeight: '700', letterSpacing: 1.5, color: GOLD, marginBottom: 4 },
  selTitle: { fontFamily: 'serif', fontSize: 22, fontWeight: '700', color: NAVY, lineHeight: 27 },
  selSub: { fontSize: 14, color: palette.muted, marginTop: 4, fontStyle: 'italic', lineHeight: 19 },
  selBtn: { marginTop: 12, alignSelf: 'flex-start', backgroundColor: GREEN, borderRadius: 8, paddingVertical: 9, paddingHorizontal: 24 },
  selBtnOwned: { backgroundColor: 'transparent', borderWidth: 1.5, borderColor: GOLD },
  selBtnText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  selBtnTextOwned: { color: GOLD },

  shelf:     { paddingTop: 20 },
  shelfTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: NAVY,
    letterSpacing: 1,
    textTransform: 'uppercase',
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  shelfRow: { paddingHorizontal: 16, gap: 12, paddingBottom: 8 },
  empty:    { padding: 40, alignItems: 'center', gap: 10 },
  emptyText:{ color: palette.muted, fontStyle: 'italic' },
})
