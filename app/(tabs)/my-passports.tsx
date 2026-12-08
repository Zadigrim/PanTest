// Collector's passport book — acquired passports, plus (for creators)
// their own drafts and test copies.
//
// Three sections, each rendered only when non-empty:
//   TESTING    — own passports moved to test (migration 032): tappable
//                into the normal viewer/stamp flow like any owned
//                passport, with End-testing and Reset-stamps actions.
//   MY DRAFTS  — own unpublished passports not in testing. Listed
//                read-only with a "Move to testing" action; the viewer
//                requires a collector_passports row, which moving to
//                testing creates (ensure_collector_passport p_test).
//   MY SHELF   — acquired passports as before. Test copies
//                (acquired_test) render in TESTING, not here.
import React from 'react'
import { View, Text, SectionList, TouchableOpacity, StyleSheet, ActivityIndicator, Image, ImageBackground, Alert } from 'react-native'
import { router, useFocusEffect } from 'expo-router'
import { useCollectorPassports, useMyCreations, acquirePassport } from '../../hooks/usePassport'
import { supabase, getCurrentUser } from '../../lib/supabase'
import { palette } from '../../lib/colors'
import { EmptyShelf } from '../../components/ui/Illustrations'
import type { Passport } from '../../types'

type Row =
  | { kind: 'acquired'; key: string; passport: Passport; acquiredAt: string; completedAt: string | null }
  | { kind: 'testing'; key: string; passport: Passport }
  | { kind: 'draft'; key: string; passport: Passport }

export default function MyPassportsScreen() {
  const { passports, loading, reload } = useCollectorPassports()
  const { drafts, testing, loading: creationsLoading, reload: reloadCreations } = useMyCreations()
  const [busyId, setBusyId] = React.useState<string | null>(null)

  useFocusEffect(
    React.useCallback(() => { reload(); reloadCreations() }, [reload, reloadCreations]),
  )

  const moveToTesting = async (p: Passport) => {
    setBusyId(p.id)
    try {
      const user = await getCurrentUser()
      if (!user) return
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: flagErr } = await (supabase as any)
        .from('passports').update({ test_mode: true }).eq('id', p.id)
      if (flagErr) {
        Alert.alert('Couldn’t move to testing', flagErr.message)
        return
      }
      const { error } = await acquirePassport(p.id, user.id, { test: true })
      if (error) {
        Alert.alert('Couldn’t move to testing', error.message)
        return
      }
      reload(); reloadCreations()
    } finally {
      setBusyId(null)
    }
  }

  const endTesting = (p: Passport) => {
    Alert.alert(
      'End testing?',
      `"${p.title}" goes back to drafts. Your test stamps stay unless you reset them first.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'End testing',
          style: 'destructive',
          onPress: async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await (supabase as any)
              .from('passports').update({ test_mode: false }).eq('id', p.id)
            reload(); reloadCreations()
          },
        },
      ],
    )
  }

  const resetStamps = (p: Passport) => {
    Alert.alert(
      'Reset test stamps?',
      'Deletes your stamps on this passport — and the journal entries attached to them — so you can test again from the start.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reset',
          style: 'destructive',
          onPress: async () => {
            const user = await getCurrentUser()
            if (!user) return
            // RLS stamps_delete_own scopes this to the caller's rows;
            // journal entries cascade (journal_entries_stamp_id_fkey).
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const { error } = await (supabase as any)
              .from('stamps').delete()
              .eq('user_id', user.id)
              .eq('passport_id', p.id)
            if (error) Alert.alert('Couldn’t reset', error.message)
            reload()
          },
        },
      ],
    )
  }

  if (loading || creationsLoading) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={palette.accent} />
      </View>
    )
  }

  const shelfRows: Row[] = passports
    .filter((cp) => !(cp as any).acquired_test)
    .map((cp) => ({
      kind: 'acquired' as const,
      key: cp.id,
      passport: (cp as any).passport,
      acquiredAt: cp.acquired_at,
      completedAt: cp.completed_at,
    }))
  const testingRows: Row[] = testing.map((p) => ({ kind: 'testing' as const, key: `t-${p.id}`, passport: p }))
  const draftRows: Row[] = drafts.map((p) => ({ kind: 'draft' as const, key: `d-${p.id}`, passport: p }))

  const sections = [
    ...(testingRows.length ? [{ title: 'Testing', data: testingRows }] : []),
    ...(draftRows.length ? [{ title: 'My drafts', data: draftRows }] : []),
    ...(shelfRows.length ? [{ title: testingRows.length || draftRows.length ? 'My shelf' : '', data: shelfRows }] : []),
  ]

  const Spine = ({ passport }: { passport: Passport }) =>
    passport.cover_thumbnail ? (
      <Image source={{ uri: passport.cover_thumbnail }} style={styles.spine} resizeMode="cover" />
    ) : (
      <View style={[styles.spine, { backgroundColor: passport.cover_bg_color }]}>
        <Text style={styles.spineEmblem}>{passport.cover_emblem ?? '🧭'}</Text>
      </View>
    )

  return (
    <ImageBackground
      source={require('../../assets/brand/okuji-bg-interior.png')}
      style={styles.container}
      imageStyle={styles.interior}
      resizeMode="cover"
    >
      <SectionList
        sections={sections}
        keyExtractor={(row) => row.key}
        renderSectionHeader={({ section }) =>
          section.title ? <Text style={styles.sectionHeader}>{section.title}</Text> : null
        }
        renderItem={({ item: row }) => {
          const passport = row.passport
          if (row.kind === 'draft') {
            return (
              <View style={styles.row}>
                <Spine passport={passport} />
                <View style={styles.rowBody}>
                  <Text style={styles.title}>{passport.title}</Text>
                  <Text style={styles.draftBadge}>Draft</Text>
                </View>
                <TouchableOpacity
                  style={styles.actionBtn}
                  disabled={busyId === passport.id}
                  onPress={() => moveToTesting(passport)}
                >
                  <Text style={styles.actionText}>
                    {busyId === passport.id ? '…' : 'Move to testing'}
                  </Text>
                </TouchableOpacity>
              </View>
            )
          }
          if (row.kind === 'testing') {
            return (
              <TouchableOpacity
                style={[styles.row, styles.testingRow]}
                onPress={() => router.push(`/passport/${passport.id}`)}
                activeOpacity={0.75}
              >
                <Spine passport={passport} />
                <View style={styles.rowBody}>
                  <Text style={styles.title}>{passport.title}</Text>
                  <Text style={styles.testingBadge}>Testing — tap to open</Text>
                  <View style={styles.testingActions}>
                    <TouchableOpacity onPress={() => resetStamps(passport)}>
                      <Text style={styles.testingAction}>Reset stamps</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => endTesting(passport)}>
                      <Text style={styles.testingAction}>End testing</Text>
                    </TouchableOpacity>
                  </View>
                </View>
                <Text style={styles.arrow}>›</Text>
              </TouchableOpacity>
            )
          }
          return (
            <TouchableOpacity
              style={styles.row}
              onPress={() => router.push(`/passport/${passport.id}`)}
              activeOpacity={0.75}
            >
              <Spine passport={passport} />
              <View style={styles.rowBody}>
                <Text style={styles.title}>{passport.title}</Text>
                {passport.description && (
                  <Text style={styles.desc} numberOfLines={1}>{passport.description}</Text>
                )}
                <Text style={styles.acquired}>
                  {row.completedAt ? '✓ Completed' : `Acquired ${new Date(row.acquiredAt).toLocaleDateString()}`}
                </Text>
              </View>
              <Text style={styles.arrow}>›</Text>
            </TouchableOpacity>
          )
        }}
        ListEmptyComponent={
          <View style={styles.empty}>
            <EmptyShelf width={220} />
            <Text style={styles.emptyText}>Your shelf is empty.</Text>
            <TouchableOpacity onPress={() => router.push('/(tabs)/')}>
              <Text style={styles.emptyLink}>Browse passports →</Text>
            </TouchableOpacity>
          </View>
        }
        contentContainerStyle={styles.list}
        showsVerticalScrollIndicator={false}
        stickySectionHeadersEnabled={false}
      />
    </ImageBackground>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: palette.cream },
  // The interior field sits softly behind the cards so the list reads as
  // pages in a passport, not a flat gray sheet. Kept low-contrast so the
  // white rows stay legible.
  interior: { opacity: 0.5 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  list: { padding: 12, flexGrow: 1 },
  sectionHeader: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    textTransform: 'uppercase',
    color: palette.muted,
    marginTop: 6,
    marginBottom: 8,
    marginLeft: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff',
    borderRadius: 10,
    marginBottom: 10,
    overflow: 'hidden',
    elevation: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.06,
    shadowRadius: 3,
  },
  testingRow: {
    borderWidth: 1,
    borderColor: palette.accent,
  },
  spine: {
    width: 56,
    height: 72,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spineEmblem: { fontSize: 22 },
  rowBody: { flex: 1, padding: 12 },
  title: { fontSize: 15, fontWeight: '700', color: palette.navy, fontFamily: 'serif' },
  desc: { fontSize: 12, color: '#888', fontStyle: 'italic', marginTop: 2 },
  acquired: { fontSize: 11, color: palette.green, marginTop: 4 },
  draftBadge: { fontSize: 11, color: palette.muted, marginTop: 4 },
  testingBadge: { fontSize: 11, color: palette.accent, marginTop: 4, fontWeight: '600' },
  testingActions: { flexDirection: 'row', gap: 16, marginTop: 6 },
  testingAction: { fontSize: 12, color: palette.navy, fontWeight: '600', textDecorationLine: 'underline' },
  actionBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginRight: 10,
    borderRadius: 8,
    backgroundColor: palette.navy,
  },
  actionText: { fontSize: 12, color: '#fff', fontWeight: '600' },
  arrow: { fontSize: 22, color: '#ccc', paddingHorizontal: 14 },
  empty: { flex: 1, paddingVertical: 60, paddingHorizontal: 40, alignItems: 'center', justifyContent: 'center', gap: 10 },
  emptyText: { fontSize: 16, color: palette.muted, marginTop: 4 },
  emptyLink: { fontSize: 14, color: palette.green, fontWeight: '600' },
})
