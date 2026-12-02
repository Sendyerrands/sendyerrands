import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';

import { Badge, Card, Divider } from '@/components/ui/atoms';
import { Button } from '@/components/ui/Button';
import { Screen, ScreenHeader, StickyBar } from '@/components/ui/Screen';
import { riderApi } from '@/lib/api/endpoints';
import { useRiderMe } from '@/lib/api/hooks';
import { pickImages, uploadImage } from '@/lib/api/uploads';
import { openInApp } from '@/lib/open-in-app';
import { useApp } from '@/store/app';
import { colors } from '@/lib/theme';

type DocState = 'approved' | 'review' | 'rejected' | 'missing';

/**
 * The five documents, and what each one is called in the database.
 *
 * This list used to carry a hardcoded `state` - NIN, licence and photo were
 * all set to 'approved' - so every rider who opened this screen was told they
 * were 60% verified and that their ID had been accepted, including an account
 * created a minute earlier that had uploaded nothing. The labels stay here
 * because they are copy; the state now comes from the rider's own record.
 */
/**
 * The blank guarantor form, for a rider who has not got one.
 *
 * This row asked for a "signed" form and opened a camera roll, with nothing
 * anywhere telling a rider where to obtain the thing they were being asked to
 * photograph. A rider raised exactly that. The upload stays a photo — a signed
 * form is a physical document — but there is now somewhere to get it from.
 *
 * Served from the PHP site rather than bundled, so replacing it is a cPanel
 * file drop and not an app release. The path is fixed for the same reason: the
 * file behind it can change forever without this line changing.
 */
const GUARANTOR_FORM_URL = 'https://sendyerrands.com/docs/guarantor-form.pdf';

/**
 * The floor on a typed statement, matching the API exactly.
 *
 * Checked here as well as server-side so the rider finds out while the
 * keyboard is still open, rather than losing a paragraph to a 400. Any
 * disagreement between the two numbers would produce a button that submits
 * and a server that refuses, so they move together.
 */
const MIN_STATEMENT = 80;

const DOCS: { id: DocumentType; label: string; hint: string }[] = [
  { id: 'NIN', label: 'NIN slip or National ID', hint: 'Front side, all corners visible' },
  { id: 'LICENCE', label: "Rider's licence", hint: 'Must be valid for 3+ months' },
  { id: 'PHOTO', label: 'Passport photograph', hint: 'Plain background, no cap' },
  { id: 'VEHICLE_PAPERS', label: 'Vehicle papers', hint: 'Registration & proof of ownership' },
  {
    id: 'GUARANTOR_FORM',
    label: 'Guarantor form',
    hint: 'Download it below and sign it, or type the statement out',
  },
];

type DocumentType = 'NIN' | 'LICENCE' | 'PHOTO' | 'VEHICLE_PAPERS' | 'GUARANTOR_FORM';

/** A document with no row at all has not been uploaded, so it reads as missing. */
function stateOf(status: string | undefined): DocState {
  if (status === 'APPROVED') return 'approved';
  if (status === 'IN_REVIEW') return 'review';
  if (status === 'REJECTED') return 'rejected';
  return 'missing';
}

const TONE: Record<DocState, { label: string; tone: 'success' | 'info' | 'error' | 'muted'; icon: keyof typeof Ionicons.glyphMap }> = {
  approved: { label: 'Approved', tone: 'success', icon: 'checkmark-circle' },
  review: { label: 'In review', tone: 'info', icon: 'time' },
  // Its own state rather than folding into "Required": a rider whose licence
  // came back rejected needs to know it was looked at and refused, not think
  // the upload failed.
  rejected: { label: 'Rejected', tone: 'error', icon: 'alert-circle' },
  missing: { label: 'Required', tone: 'muted', icon: 'add-circle-outline' },
};

/** Rider verification (design.md §10) — document upload + status. */
export default function RiderVerify() {
  const router = useRouter();
  const { data: rider } = useRiderMe();
  const { token } = useApp();
  const queryClient = useQueryClient();

  /** Which document is mid-upload, so only that row shows a spinner. */
  const [busy, setBusy] = useState<DocumentType | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  /**
   * The typed-statement sheet.
   *
   * Its error is kept apart from `failed` because the sheet covers the page:
   * a message written behind it is a message nobody reads.
   */
  const [pasteOpen, setPasteOpen] = useState(false);
  const [statement, setStatement] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);

  /**
   * Pick, upload, file.
   *
   * All of this existed already and was simply never connected: the API has
   * had POST /rider/documents since the rider flow shipped, uploads.ts has had
   * a 'rider-documents' folder, and these rows were Pressable with no onPress.
   * Riders tapped them, nothing happened, and there was no way to tell that
   * from a failed upload.
   */
  async function upload(type: DocumentType) {
    if (!token || busy) return;
    setFailed(null);
    try {
      const [asset] = await pickImages(1);
      // No asset means they backed out of the picker or refused permission;
      // neither is an error worth shouting about.
      if (!asset) return;

      setBusy(type);
      const url = await uploadImage(asset, 'rider-documents', token);
      await riderApi.submitDocument(type, { fileUrl: url }, token);
      await queryClient.invalidateQueries({ queryKey: ['rider-me'] });
    } catch (err) {
      setFailed(err instanceof Error ? err.message : 'That upload did not go through.');
    } finally {
      setBusy(null);
    }
  }

  /**
   * File the guarantor statement as text.
   *
   * A rider raised that the guarantor row asked them to photograph a document
   * nobody had given them. Supplying the blank form fixed half of that; this
   * is the other half, for the guarantor who writes the statement into a
   * message instead of onto paper. It lands in the same row, the same column
   * pair and the same review queue as a photographed one -- and ops reads the
   * text itself rather than following a link.
   */
  async function submitStatement() {
    if (!token || busy) return;
    const text = statement.trim();
    if (text.length < MIN_STATEMENT) {
      setPasteError(
        `That is too short to be a statement. Add at least ${MIN_STATEMENT - text.length} more characters.`
      );
      return;
    }
    setPasteError(null);
    setBusy('GUARANTOR_FORM');
    try {
      await riderApi.submitDocument('GUARANTOR_FORM', { textBody: text }, token);
      await queryClient.invalidateQueries({ queryKey: ['rider-me'] });
      setPasteOpen(false);
      setStatement('');
    } catch (err) {
      setPasteError(err instanceof Error ? err.message : 'That did not go through.');
    } finally {
      setBusy(null);
    }
  }

  const docs = DOCS.map((d) => ({
    ...d,
    state: stateOf(rider?.documents?.find((r) => r.type === d.id)?.status),
  }));
  const done = docs.filter((d) => d.state === 'approved').length;
  const pct = Math.round((done / docs.length) * 100);

  return (
    <Screen className="bg-surface">
      <View className="bg-white">
        <ScreenHeader title="Rider verification" onBack={() => router.replace('/rider')} />
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 130 }} showsVerticalScrollIndicator={false}>
        {/* progress */}
        <Card className="p-4">
          <View className="flex-row items-center mb-3">
            <View className="flex-1">
              <Text className="text-ink text-[17px] font-bold">You&apos;re {pct}% verified</Text>
              <Text className="text-muted text-[13px] mt-0.5">
                {done} of {docs.length} documents approved
              </Text>
            </View>
            <View className="w-12 h-12 rounded-full bg-pink-50 items-center justify-center">
              <Ionicons name="shield-checkmark-outline" size={22} color={colors.pink[600]} />
            </View>
          </View>
          <View className="h-2 rounded-full bg-surface overflow-hidden">
            <View style={{ width: `${pct}%` }} className="h-full rounded-full bg-pink-600" />
          </View>
        </Card>

        <View className="flex-row items-start bg-info/10 rounded-md p-3.5 mt-4">
          <Ionicons name="information-circle" size={17} color={colors.info} />
          <Text className="text-info text-[13px] ml-2.5 flex-1 leading-[18px]">
            You can browse jobs now, but you can&apos;t accept any until every document is approved.
            Reviews take under 24 hours.
          </Text>
        </View>

        {/* documents */}
        <Text className="text-muted text-[13px] font-semibold mt-6 mb-2.5">DOCUMENTS</Text>
        <Card>
          {docs.map((doc, i) => {
            const t = TONE[doc.state];
            return (
              <View key={doc.id}>
                {i > 0 ? <Divider className="mx-4" /> : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    doc.state === 'approved'
                      ? `${doc.label}, approved`
                      : `${doc.label}, ${t.label}. Tap to upload.`
                  }
                  // An approved document is not re-uploadable: replacing it
                  // would quietly send the rider back into review.
                  disabled={doc.state === 'approved' || busy !== null}
                  onPress={() => upload(doc.id)}
                  className="flex-row items-center px-4 py-3.5 active:bg-surface"
                >
                  <View
                    className={`w-10 h-10 rounded-md items-center justify-center mr-3 ${
                      doc.state === 'missing' ? 'border-[1.5px] border-dashed border-pink-200 bg-pink-50' : 'bg-surface'
                    }`}
                  >
                    <Ionicons
                      name={doc.state === 'missing' ? 'cloud-upload-outline' : 'document-text-outline'}
                      size={18}
                      color={doc.state === 'missing' ? colors.pink[400] : colors.body}
                    />
                  </View>
                  <View className="flex-1 pr-2">
                    <Text className="text-ink text-[15px] font-medium">{doc.label}</Text>
                    <Text className="text-muted text-[13px] mt-0.5">{doc.hint}</Text>
                    {/*
                      Only on this row: it is the one document a rider cannot
                      simply photograph something they already own. Nested
                      inside the row's Pressable, so it stops the tap from
                      reaching the uploader — downloading the blank form and
                      uploading the signed one are different intentions and
                      must not share a tap target.
                    */}
                    {doc.id === 'GUARANTOR_FORM' ? (
                      <View className="flex-row items-center flex-wrap mt-1.5">
                        <Text
                          onPress={(e) => {
                            e.stopPropagation();
                            void openInApp(GUARANTOR_FORM_URL);
                          }}
                          suppressHighlighting
                          accessibilityRole="link"
                          className="text-pink-600 text-[13px] font-semibold"
                        >
                          Download the blank form
                        </Text>
                        {/*
                          Not offered once the form is approved: submitting
                          again would quietly reset the row to In review, and
                          send a rider who is already cleared back into the
                          queue for no reason.
                        */}
                        {doc.state !== 'approved' ? (
                          <>
                            <Text className="text-muted text-[13px] px-2">or</Text>
                            <Text
                              onPress={(e) => {
                                e.stopPropagation();
                                setPasteError(null);
                                setStatement('');
                                setPasteOpen(true);
                              }}
                              suppressHighlighting
                              accessibilityRole="button"
                              className="text-pink-600 text-[13px] font-semibold"
                            >
                              type the statement
                            </Text>
                          </>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                  {busy === doc.id ? (
                    <ActivityIndicator size="small" color={colors.pink[600]} />
                  ) : (
                    <Badge label={t.label} tone={t.tone} icon={t.icon} />
                  )}
                </Pressable>
              </View>
            );
          })}
        </Card>

        {failed ? (
          <Text className="text-error text-[13px] mt-2.5">{failed}</Text>
        ) : null}

        {/* bank */}
        <Text className="text-muted text-[13px] font-semibold mt-6 mb-2.5">PAYOUT ACCOUNT</Text>
        {/*
          The rider's own account, or an honest blank.

          This card was hardcoded to "GTBank ••4471 / Emeka Adeyemi" — a name
          from the mock fixtures — so every rider on the platform was shown a
          stranger's bank details as their own payout destination, and the
          "Change" label did nothing. The real editor has always been at
          /rider/payout-account; this now shows what is actually on file and
          opens it.
        */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            rider?.bankAccountNo
              ? `Payout account ${rider.bankName}. Tap to change.`
              : 'No payout account yet. Tap to add one.'
          }
          onPress={() => router.push('/rider/payout-account')}
        >
          <Card className="flex-row items-center p-4">
            <View className="w-10 h-10 rounded-full bg-pink-50 items-center justify-center mr-3">
              <Ionicons name="card-outline" size={18} color={colors.pink[600]} />
            </View>
            <View className="flex-1">
              {rider?.bankAccountNo ? (
                <>
                  <Text className="text-ink text-[15px] font-semibold">
                    {rider.bankName} ••{rider.bankAccountNo.slice(-4)}
                  </Text>
                  <Text className="text-muted text-[13px] mt-0.5">
                    {rider.bankAccountName ?? 'Name not confirmed yet'}
                  </Text>
                </>
              ) : (
                <>
                  <Text className="text-ink text-[15px] font-semibold">No payout account yet</Text>
                  <Text className="text-muted text-[13px] mt-0.5">
                    Add one, or your earnings have nowhere to go.
                  </Text>
                </>
              )}
            </View>
            <Text className="text-pink-600 text-[13px] font-semibold">
              {rider?.bankAccountNo ? 'Change' : 'Add'}
            </Text>
          </Card>
        </Pressable>
      </ScrollView>

      <StickyBar>
        {/* Uploading happens on the rows themselves, so this is just the way
            back. */}
        <Button
          title="Back to dashboard"
          icon="arrow-back"
          onPress={() => router.replace('/rider')}
        />
      </StickyBar>

      {/*
        Typing the statement instead of photographing it.

        A full Modal rather than an inline field because a statement is a
        paragraph, and a paragraph typed into a row on a list screen fights
        the keyboard for the whole screen. Its own surface gives the text
        somewhere to go and the rider somewhere to read it back.
      */}
      <Modal
        visible={pasteOpen}
        animationType="slide"
        onRequestClose={() => setPasteOpen(false)}
      >
        <Screen>
          <View className="flex-row items-center px-4 py-3 border-b border-hairline">
            <Text className="text-ink text-[18px] font-bold flex-1">Guarantor statement</Text>
            <Pressable
              onPress={() => setPasteOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Close"
              className="p-2"
            >
              <Ionicons name="close" size={22} color={colors.ink} />
            </Pressable>
          </View>

          <ScrollView
            contentContainerStyle={{ padding: 16, paddingBottom: 160 }}
            keyboardShouldPersistTaps="handled"
          >
            <Text className="text-body text-[15px] leading-[21px] mb-3">
              Paste or type what your guarantor wrote. Include their full name, their phone
              number, and how they know you.
            </Text>

            <View className="bg-surface rounded-md px-4 py-3">
              <TextInput
                value={statement}
                onChangeText={setStatement}
                placeholder="I, [full name] of [address], confirm that I know..."
                placeholderTextColor={colors.muted}
                multiline
                /* Android starts multiline text vertically centred, which puts
                   the caret in the middle of an empty box. */
                textAlignVertical="top"
                autoFocus
                maxLength={4000}
                accessibilityLabel="Guarantor statement"
                className="text-ink text-[15px] leading-[21px]"
                style={{ minHeight: 200, outlineStyle: 'none' } as never}
              />
            </View>

            <Text className="text-muted text-[13px] mt-1.5">
              {statement.trim().length} of 4000 characters
            </Text>

            {pasteError ? (
              <Text className="text-error text-[13px] mt-2.5">{pasteError}</Text>
            ) : null}
          </ScrollView>

          <StickyBar>
            <Button
              title="Submit statement"
              icon="checkmark"
              loading={busy === 'GUARANTOR_FORM'}
              disabled={statement.trim().length < MIN_STATEMENT}
              onPress={() => void submitStatement()}
            />
          </StickyBar>
        </Screen>
      </Modal>
    </Screen>
  );
}
